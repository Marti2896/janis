import Fastify from "fastify";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { buildFatturaXml } from "../sdi/fatturapa/build.ts";
import type { FatturaModel } from "../sdi/fatturapa/types.ts";
import { signCadesBes } from "../sdi/sign/cades.ts";
import { generateTestCert } from "../sdi/sign/test-cert.ts";
import { RICEZIONE_FATTURE_PATH, parseRiceviFatture, receiveInvoice, registerRicezioneFatture } from "./http/ricezione-fatture.ts";
import { RICEZIONE_PATH, SoapFaultError, registerSdiReceiver } from "./notifications.ts";

/** Consegna fattura (WSR01) sul canale SDICoop: operazione RiceviFatture (elemento fileSdIConMetadati del WSDL). */

const rnd = (n: number) => String(Math.floor(Math.random() * 10 ** n)).padStart(n, "0");
const sede = { indirizzo: "Via Roma 1", cap: "00100", comune: "Roma", provincia: "RM", nazione: "IT" };

/** Fattura B2B come quelle dello script sdi-wst. */
async function fattura(numero: string) {
  const model: FatturaModel = {
    cedente: { idPaese: "IT", partitaIva: rnd(11), denominazione: "Fornitore WSR Spa", regimeFiscale: "RF01", sede },
    cessionario: { idPaese: "IT", partitaIva: rnd(11), denominazione: "Destinatario WSR", sede },
    codiceDestinatario: "ABCDEFG",
    progressivoInvio: rnd(5),
    tipoDocumento: "TD01",
    data: "2026-11-30",
    numero,
    righe: [{ descrizione: "Servizio", prezzoUnitarioCents: 10000, aliquotaBp: 2200 }],
  };
  const r = await buildFatturaXml(model);
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r;
}

function busta(
  op: string,
  o: { sdiIdentifier?: string; nomeFile: string; bytes: Buffer; metadati?: { nome: string; bytes: Buffer } },
): string {
  const ns = "http://www.fatturapa.gov.it/sdi/ws/ricezione/v1.0/types";
  const meta = o.metadati ? `<NomeFileMetadati>${o.metadati.nome}</NomeFileMetadati><Metadati>${o.metadati.bytes.toString("base64")}</Metadati>` : "";
  return (
    `<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/"><soapenv:Body>` +
    `<types:${op} xmlns:types="${ns}">${o.sdiIdentifier ? `<IdentificativoSdI>${o.sdiIdentifier}</IdentificativoSdI>` : ""}` +
    `<NomeFile>${o.nomeFile}</NomeFile><File>${o.bytes.toString("base64")}</File>${meta}</types:${op}></soapenv:Body></soapenv:Envelope>`
  );
}

const metadatiXml = (sdiId: string, nomeFile: string) =>
  Buffer.from(
    `<?xml version="1.0" encoding="UTF-8"?><types:FileMetadati xmlns:types="http://www.fatturapa.gov.it/sdi/messaggi/v1.0" versione="1.0">` +
      `<IdentificativoSdI>${sdiId}</IdentificativoSdI><NomeFile>${nomeFile}</NomeFile><CodiceDestinatario>ABCDEFG</CodiceDestinatario>` +
      `<Formato>FPR12</Formato><TentativiInvio>1</TentativiInvio><MessageId>1</MessageId></types:FileMetadati>`,
  );

/** Pool che fallisce se toccato: gli errori di firma/schema vanno rilevati prima del DB. */
const untouchable = (() => {
  const q = async () => {
    throw new Error("DB toccato");
  };
  return { query: q, connect: q } as unknown as pg.Pool;
})();

describe("consegna fattura: controlli prima del DB", () => {
  it("XML non conforme allo schema FatturaPA: SoapFaultError, nessun accesso al DB", async () => {
    const f = await fattura("1");
    const bad = f.xml.replace(/<Numero>1<\/Numero>/, "");
    expect(bad).not.toBe(f.xml);
    const soap = busta("fileSdIConMetadati", { sdiIdentifier: rnd(12), nomeFile: f.nomeFile, bytes: Buffer.from(bad) });
    await expect(receiveInvoice(untouchable, soap)).rejects.toBeInstanceOf(SoapFaultError);
    await expect(receiveInvoice(untouchable, soap)).rejects.toThrow(/schema FatturaPA/);
  });

  it("P7M con firma alterata: SoapFaultError", async () => {
    const f = await fattura("2");
    const p7m = await signCadesBes(f.xml, generateTestCert("Fornitore"));
    p7m[p7m.length - 5] ^= 0xff;
    const soap = busta("fileSdIConMetadati", { sdiIdentifier: rnd(12), nomeFile: `${f.nomeFile}.p7m`, bytes: p7m });
    await expect(receiveInvoice(untouchable, soap)).rejects.toThrow(/CAdES-BES/);
  });

  it("su trasmissione-fatture: XML non valido = Fault SOAP 500", async () => {
    const app = Fastify();
    registerSdiReceiver(app, { pool: untouchable, sdiEnv: "demo" });
    const f = await fattura("3");
    const res = await app.inject({
      method: "POST",
      url: RICEZIONE_PATH,
      headers: { "content-type": "text/xml" },
      payload: busta("RiceviFatture", { sdiIdentifier: rnd(12), nomeFile: f.nomeFile, bytes: Buffer.from(f.xml.replace(/<Numero>3<\/Numero>/, "")) }),
    });
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatch(/<faultstring>Fattura non valida/);
  });

  it("operazione sconosciuta: comportamento invariato", async () => {
    const app = Fastify();
    registerSdiReceiver(app, { pool: untouchable, sdiEnv: "demo" });
    const res = await app.inject({
      method: "POST",
      url: RICEZIONE_PATH,
      headers: { "content-type": "text/xml" },
      payload: busta("OperazioneInventata", { sdiIdentifier: "1", nomeFile: "x.xml", bytes: Buffer.from("<a/>") }),
    });
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatch(/Operazione SdI non ancora supportata: OperazioneInventata/);
  });

  it("fileSdIAccoglienza (input di RiceviFile, lato trasmissione) non e' una consegna fattura", async () => {
    const app = Fastify();
    registerSdiReceiver(app, { pool: untouchable, sdiEnv: "demo" });
    const f = await fattura("4");
    const res = await app.inject({
      method: "POST",
      url: RICEZIONE_PATH,
      headers: { "content-type": "text/xml" },
      payload: busta("fileSdIAccoglienza", { nomeFile: f.nomeFile, bytes: Buffer.from(f.xml) }),
    });
    expect(res.statusCode).toBe(500);
    expect(res.body).toMatch(/non ancora supportata: fileSdIAccoglienza/);
  });

  it("RiceviFatture senza IdentificativoSdI: Fault", async () => {
    const f = await fattura("5");
    await expect(receiveInvoice(untouchable, busta("RiceviFatture", { nomeFile: f.nomeFile, bytes: Buffer.from(f.xml) }))).rejects.toThrow(/RiceviFatture incompleta/);
  });

  it("parseRiceviFatture legge anche NomeFileMetadati e Metadati", () => {
    const meta = metadatiXml("123", "IT1_abc.xml");
    const r = parseRiceviFatture(busta("RiceviFatture", { sdiIdentifier: "123", nomeFile: "IT1_abc.xml", bytes: Buffer.from("<x/>"), metadati: { nome: "IT1_abc_MT_001.xml", bytes: meta } }));
    expect(r.metadati?.fileName).toBe("IT1_abc_MT_001.xml");
    expect(Buffer.compare(r.metadati!.bytes, meta)).toBe(0);
    expect(parseRiceviFatture(busta("riceviFatture", { sdiIdentifier: "1", nomeFile: "a.xml", bytes: Buffer.from("<x/>") })).metadati).toBeNull();
  });
});

const url = process.env.DATABASE_URL ?? "postgres://sdi:sdi_dev_only@localhost:54320/sdi_channel";
const pool = new pg.Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 1500 });
let dbReady = false;
try {
  await pool.query("select 1 from received_invoices limit 1");
  dbReady = true;
} catch {
  console.warn("[ricezione-fattura-wsr.test] Postgres non disponibile: test DB saltati");
}
afterAll(() => pool.end());

describe.skipIf(!dbReady)("consegna fattura (WSR01) con salvataggio", () => {
  const app = Fastify();
  registerSdiReceiver(app, { pool, sdiEnv: "demo" });
  registerRicezioneFatture(app, { pool, sdiEnv: "demo" });
  const post = (path: string, payload: string) => app.inject({ method: "POST", url: path, headers: { "content-type": "text/xml" }, payload });

  it("XML non firmato su trasmissione-fatture: salvata, audit e risposta ER01", async () => {
    const f = await fattura("10");
    const sdiId = rnd(12);
    const res = await post(RICEZIONE_PATH, busta("fileSdIConMetadati", { sdiIdentifier: sdiId, nomeFile: f.nomeFile, bytes: Buffer.from(f.xml) }));
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatch(/<Esito>ER01<\/Esito>/);
    const row = (await pool.query("select id, file_kind, numero, file_name from received_invoices where sdi_identifier = $1", [sdiId])).rows[0];
    expect(row).toMatchObject({ file_kind: "xml", numero: "10", file_name: f.nomeFile });
    const audit = await pool.query("select 1 from audit_log where event = 'received_invoice.stored' and entity_id = $1", [row.id]);
    expect(audit.rowCount).toBe(1);
  });

  it("P7M firmato su ricezione-fatture: firma verificata, salvato come p7m", async () => {
    const f = await fattura("11");
    const p7m = await signCadesBes(f.xml, generateTestCert("Fornitore"));
    const sdiId = rnd(12);
    const res = await post(RICEZIONE_FATTURE_PATH, busta("fileSdIConMetadati", { sdiIdentifier: sdiId, nomeFile: `${f.nomeFile}.p7m`, bytes: p7m }));
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatch(/ER01/);
    const row = (await pool.query("select file_kind, numero, original_bytes from received_invoices where sdi_identifier = $1", [sdiId])).rows[0];
    expect(row).toMatchObject({ file_kind: "p7m", numero: "11" });
    expect(Buffer.compare(row.original_bytes, p7m)).toBe(0);
  });

  it("RiceviFatture con metadati: fattura e file metadati salvati, risposta SOAP ER01", async () => {
    const f = await fattura("12");
    const sdiId = rnd(12);
    const meta = metadatiXml(sdiId, f.nomeFile);
    const res = await post(
      RICEZIONE_FATTURE_PATH,
      busta("RiceviFatture", { sdiIdentifier: sdiId, nomeFile: f.nomeFile, bytes: Buffer.from(f.xml), metadati: { nome: "IT_MT_001.xml", bytes: meta } }),
    );
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatch(/<types:rispostaRiceviFatture[^>]*><Esito>ER01<\/Esito>/);
    const row = (await pool.query("select metadati_file_name, metadati_bytes from received_invoices where sdi_identifier = $1", [sdiId])).rows[0];
    expect(row.metadati_file_name).toBe("IT_MT_001.xml");
    expect(Buffer.compare(row.metadati_bytes, meta)).toBe(0);
  });

  it("XML non valido: nessuna fattura salvata e rifiuto in audit_log", async () => {
    const f = await fattura("13");
    const sdiId = rnd(12);
    const res = await post(RICEZIONE_PATH, busta("fileSdIConMetadati", { sdiIdentifier: sdiId, nomeFile: f.nomeFile, bytes: Buffer.from(f.xml.replace(/<Numero>13<\/Numero>/, "")) }));
    expect(res.statusCode).toBe(500);
    expect((await pool.query("select 1 from received_invoices where sdi_identifier = $1", [sdiId])).rowCount).toBe(0);
    const ev = await pool.query("select 1 from audit_log where event = 'received_invoice.rejected' and detail->>'motivo' like 'Fattura non valida%' and created_at > now() - interval '1 minute'");
    expect(ev.rowCount).toBeGreaterThan(0);
  });
});
