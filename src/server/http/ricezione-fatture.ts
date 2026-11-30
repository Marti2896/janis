import { XMLParser } from "fast-xml-parser";
import type { FastifyInstance, FastifyReply } from "fastify";
import type pg from "pg";
import {
  SoapFaultError,
  ensureXmlParser,
  isNotificationOperation,
  parseNotification,
  processNotification,
  soapFault,
  soapOk,
  soapOperation,
} from "../notifications.ts";
import { validateFatturaXml } from "../../sdi/fatturapa/validate.ts";
import { extractReceivedMeta, storeReceivedInvoice } from "../received-repo.ts";
import type { StoreReceivedResult } from "../received-repo.ts";

export const RICEZIONE_FATTURE_PATH = "/sdi/ricezione/ricezione-fatture";

const parser = new XMLParser({ removeNSPrefix: true, parseTagValue: false, trimValues: true });

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : null);

/**
 * Elementi SOAP con cui SdI consegna una fattura al destinatario.
 * - fileSdIConMetadati: elemento del WSDL RicezioneFatture_v1.0 (operazione RiceviFatture), quello che SdI invia davvero.
 * - RiceviFatture: nome dell'operazione, usato dalle buste demo e da alcuni client.
 * - fileSdIAccoglienza: stessa struttura usata in trasmissione; accettato per tolleranza (senza IdentificativoSdI si usa il NomeFile).
 */
const INVOICE_DELIVERY_OPS = new Set(["fileSdIConMetadati", "RiceviFatture", "fileSdIAccoglienza"]);

export function isInvoiceDelivery(op: string): boolean {
  return INVOICE_DELIVERY_OPS.has(op);
}

/** Legge IdentificativoSdI, NomeFile e File (base64) dalla busta di consegna fattura (vedi INVOICE_DELIVERY_OPS). */
export function parseRiceviFatture(soapXml: string): { sdiIdentifier: string; fileName: string; bytes: Buffer } {
  let node: Record<string, unknown> | undefined;
  let op = "RiceviFatture";
  try {
    const body = (parser.parse(soapXml) as { Envelope?: { Body?: Record<string, Record<string, unknown>> } }).Envelope?.Body ?? {};
    op = Object.keys(body).find(isInvoiceDelivery) ?? op;
    node = body[op];
  } catch {
    throw new SoapFaultError("XML malformato");
  }
  const fileName = text(node?.NomeFile);
  const sdiIdentifier = text(node?.IdentificativoSdI) ?? (op === "fileSdIAccoglienza" ? fileName : null);
  const b64 = text(node?.File);
  if (!sdiIdentifier || !fileName || !b64) throw new SoapFaultError("fileSdIConMetadati incompleto", op);
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length === 0) throw new SoapFaultError("File vuoto", op);
  return { sdiIdentifier, fileName, bytes };
}

/**
 * Riceve una fattura consegnata da SdI: estrae l'XML (verificando la firma se P7M), lo valida con lo schema
 * FatturaPA v1.2.4 e lo salva in received_invoices (audit received_invoice.stored). Errori = SoapFaultError.
 */
export async function receiveInvoice(pool: pg.Pool, soapXml: string): Promise<StoreReceivedResult> {
  const op = soapOperation(soapXml);
  const input = parseRiceviFatture(soapXml);
  const { xml } = extractReceivedMeta(input.fileName, input.bytes);
  const valid = await validateFatturaXml(xml);
  if (!valid.ok) {
    const e = valid.errors[0];
    throw new SoapFaultError(`Fattura non valida (schema FatturaPA): ${e ? `${e.path}: ${e.message}` : "errore XSD"}`, op);
  }
  const r = await storeReceivedInvoice(pool, input);
  if (r.result === "duplicate") throw new SoapFaultError("IdentificativoSdI duplicato: fattura già ricevuta", op);
  return r;
}

const TYPES_RICEZIONE_NS = "http://www.fatturapa.gov.it/sdi/ws/ricezione/v1.0/types";

/** Risposta a RiceviFatture prevista dal WSDL RicezioneFatture_v1.0: Esito ER01 = fattura ricevuta. */
export const soapRispostaRiceviFatture =
  `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body>` +
  `<types:rispostaRiceviFatture xmlns:types="${TYPES_RICEZIONE_NS}"><Esito>ER01</Esito></types:rispostaRiceviFatture></soapenv:Body></soapenv:Envelope>`;

/**
 * Servizio SOAP RicezioneFatture: SdI consegna le fatture passive (RiceviFatture); sullo stesso endpoint
 * arrivano anche DT e SE. Con sdiEnv production risponde sempre Fault senza toccare il DB.
 */
export function registerRicezioneFatture(app: FastifyInstance, deps: { pool: pg.Pool; sdiEnv: string }): void {
  ensureXmlParser(app);
  const fault = (reply: FastifyReply, msg: string) => reply.code(500).type("text/xml; charset=utf-8").send(soapFault(msg));

  app.post(RICEZIONE_FATTURE_PATH, async (req, reply) => {
    if (deps.sdiEnv === "production") return fault(reply, "Ricezione fatture non abilitata in production");
    const body = typeof req.body === "string" ? req.body : "";
    try {
      const op = soapOperation(body);
      if (isInvoiceDelivery(op)) {
        const r = await receiveInvoice(deps.pool, body);
        req.log.info({ result: r.result, receivedId: r.id, assigned: r.tenantId !== null }, "fattura passiva elaborata");
        return reply.code(200).type("text/xml; charset=utf-8").send(soapRispostaRiceviFatture);
      } else if (op === "NotificaDecorrenzaTermini" || op === "ScartoEsitoCommittente") {
        const n = await parseNotification(body);
        const result = await processNotification(deps.pool, n);
        req.log.info({ result, type: n.type }, "notifica SdI elaborata");
      } else {
        const hint = isNotificationOperation(op) ? "usare l'endpoint trasmissione-fatture" : "operazione non supportata";
        throw new SoapFaultError(`Operazione SdI non supportata su RicezioneFatture: ${op} (${hint})`, op);
      }
      return reply.code(200).type("text/xml; charset=utf-8").send(soapOk);
    } catch (err) {
      if (err instanceof SoapFaultError) {
        await deps.pool
          .query(
            `insert into audit_log (event, entity, entity_id, detail, outcome) values ('received_invoice.rejected', 'received_invoice', $1, $2, 'error')`,
            [err.operation ?? "", JSON.stringify({ motivo: err.message })],
          )
          .catch(() => {});
        return fault(reply, err.message);
      }
      req.log.error({ err }, "errore ricezione fattura passiva");
      return fault(reply, "Errore interno");
    }
  });
}
