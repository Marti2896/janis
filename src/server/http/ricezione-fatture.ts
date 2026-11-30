import { XMLParser } from "fast-xml-parser";
import type { FastifyInstance, FastifyReply } from "fastify";
import type pg from "pg";
import {
  SoapFaultError,
  canonicalOperation,
  ensureXmlParser,
  isNotificationOperation,
  parseNotification,
  processNotification,
  sendOneWayAck,
  soapFault,
  soapOperation,
} from "../notifications.ts";
import { validateFatturaXml } from "../../sdi/fatturapa/validate.ts";
import { extractReceivedMeta, storeReceivedInvoice } from "../received-repo.ts";
import type { StoreReceivedResult } from "../received-repo.ts";

export const RICEZIONE_FATTURE_PATH = "/sdi/ricezione/ricezione-fatture";

const parser = new XMLParser({ removeNSPrefix: true, parseTagValue: false, trimValues: true });

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : typeof v === "number" ? String(v) : null);

/**
 * Consegna di una fattura al destinatario: operazione RiceviFatture del servizio RicezioneFatture
 * (RicezioneFatture_v1.0.wsdl). Nel Body puo' comparire il nome dell'operazione (RiceviFatture, anche con
 * l'iniziale minuscola) o l'elemento di input del WSDL, fileSdIConMetadati.
 * NB: fileSdIAccoglienza NON e' una consegna: e' l'input di RiceviFile, che chiamiamo noi quando trasmettiamo.
 */
const INVOICE_DELIVERY_OPS = new Set(["RiceviFatture", "riceviFatture", "fileSdIConMetadati"]);

export function isInvoiceDelivery(op: string): boolean {
  return INVOICE_DELIVERY_OPS.has(op);
}

export interface RiceviFattureInput {
  sdiIdentifier: string;
  fileName: string;
  bytes: Buffer;
  /** File metadati (NomeFileMetadati + Metadati base64), se presente nella busta. */
  metadati: { fileName: string | null; bytes: Buffer } | null;
}

/** Legge IdentificativoSdI, NomeFile, File e i metadati (NomeFileMetadati, Metadati) dalla busta RiceviFatture. */
export function parseRiceviFatture(soapXml: string): RiceviFattureInput {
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
  const sdiIdentifier = text(node?.IdentificativoSdI);
  const b64 = text(node?.File);
  if (!sdiIdentifier || !fileName || !b64) throw new SoapFaultError("RiceviFatture incompleta (IdentificativoSdI, NomeFile, File)", op);
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length === 0) throw new SoapFaultError("File vuoto", op);
  const metaB64 = text(node?.Metadati);
  const metaBytes = metaB64 ? Buffer.from(metaB64, "base64") : null;
  const metadati = metaBytes && metaBytes.length > 0 ? { fileName: text(node?.NomeFileMetadati), bytes: metaBytes } : null;
  return { sdiIdentifier, fileName, bytes, metadati };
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
      const bodyElement = soapOperation(body);
      const op = canonicalOperation(bodyElement);
      if (isInvoiceDelivery(bodyElement)) {
        const r = await receiveInvoice(deps.pool, body);
        req.log.info({ result: r.result, receivedId: r.id, assigned: r.tenantId !== null }, "fattura passiva elaborata");
        return reply.code(200).type("text/xml; charset=utf-8").send(soapRispostaRiceviFatture);
      } else if (op === "NotificaDecorrenzaTermini" || op === "ScartoEsitoCommittente") {
        const n = await parseNotification(body);
        const result = await processNotification(deps.pool, n);
        req.log.info({ result, type: n.type }, "notifica SdI elaborata");
        // Operazione one-way: nessuna Response SOAP.
        return sendOneWayAck(reply);
      } else {
        const hint = isNotificationOperation(op) ? "usare l'endpoint trasmissione-fatture" : "operazione non supportata";
        throw new SoapFaultError(`Operazione SdI non supportata su RicezioneFatture: ${bodyElement} (${hint})`, bodyElement);
      }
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
