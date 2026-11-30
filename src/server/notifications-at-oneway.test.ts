import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { buildDemoNotificationSoap } from "../sdi/messaggi/demo-notification.ts";
import type { DemoNotificationOptions } from "../sdi/messaggi/demo-notification.ts";
import { RICEZIONE_FATTURE_PATH, registerRicezioneFatture } from "./http/ricezione-fatture.ts";
import { RICEZIONE_PATH, isNotificationOperation, parseNotification, registerSdiReceiver } from "./notifications.ts";

// AttestazioneTrasmissioneFattura (AT), elementi SOAP con iniziale minuscola e risposte one-way senza corpo.

/** Busta con l'elemento del Body con l'iniziale minuscola (forma document/literal del WSDL). */
const lower = (soap: string, op: string) => soap.replaceAll(`types:${op}`, `types:${op.charAt(0).toLowerCase()}${op.slice(1)}`);

describe("parseNotification AT", () => {
  it("AT: tipo, destinatario e NomeFile", async () => {
    const n = await parseNotification(buildDemoNotificationSoap({ tipo: "AT", sdiIdentifier: "21", nomeFile: "IT1_a.xml.p7m", messageId: "M7" }));
    expect(n).toMatchObject({ type: "AT", sdiIdentifier: "21", nomeFile: "IT1_a.xml.p7m", messageId: "M7", destinatario: "UFE7RT" });
  });

  it("AT con elemento SOAP attestazioneTrasmissioneFattura (minuscolo)", async () => {
    const soap = lower(buildDemoNotificationSoap({ tipo: "AT", sdiIdentifier: "22", nomeFile: "f.xml" }), "AttestazioneTrasmissioneFattura");
    expect(soap).toContain("types:attestazioneTrasmissioneFattura");
    expect((await parseNotification(soap)).type).toBe("AT");
  });

  it("RC con elemento SOAP ricevutaConsegna (minuscolo): validata come prima", async () => {
    const soap = lower(buildDemoNotificationSoap({ tipo: "RC", sdiIdentifier: "23", nomeFile: "f.xml" }), "RicevutaConsegna");
    expect(isNotificationOperation("ricevutaConsegna")).toBe(true);
    expect((await parseNotification(soap)).type).toBe("RC");
  });

  it("AT senza MessageId: rifiutata", async () => {
    const soap = buildDemoNotificationSoap({ tipo: "AT", sdiIdentifier: "24", nomeFile: "f.xml" });
    const inner = Buffer.from(/<File>([^<]+)<\/File>/.exec(soap)![1], "base64").toString("utf8").replace(/<MessageId>[^<]*<\/MessageId>/, "");
    const broken = soap.replace(/<File>[^<]+<\/File>/, `<File>${Buffer.from(inner).toString("base64")}</File>`);
    await expect(parseNotification(broken)).rejects.toThrow(/Messaggio SdI non valido/);
  });

  it("AT senza HashFileOriginale (obbligatorio in v1.1): rifiutata dalla validazione XSD", async () => {
    const soap = buildDemoNotificationSoap({ tipo: "AT", sdiIdentifier: "25", nomeFile: "f.xml" });
    const inner = Buffer.from(/<File>([^<]+)<\/File>/.exec(soap)![1], "base64").toString("utf8").replace(/<HashFileOriginale>[^<]*<\/HashFileOriginale>/, "");
    const broken = soap.replace(/<File>[^<]+<\/File>/, `<File>${Buffer.from(inner).toString("base64")}</File>`);
    await expect(parseNotification(broken)).rejects.toThrow(/Messaggio SdI non valido.*HashFileOriginale/);
  });

  it("AT con messaggio interno nel formato v1.0 (NotificaFileNonRecapitabile): accettata", async () => {
    const soap = buildDemoNotificationSoap({ tipo: "AT", sdiIdentifier: "26", nomeFile: "f.xml" });
    const inner = Buffer.from(/<File>([^<]+)<\/File>/.exec(soap)![1], "base64")
      .toString("utf8")
      .replaceAll("ns3:AttestazioneTrasmissioneFattura", "ns3:NotificaFileNonRecapitabile")
      .replace(/<HashFileOriginale>[^<]*<\/HashFileOriginale>/, "");
    const old = soap.replace(/<File>[^<]+<\/File>/, `<File>${Buffer.from(inner).toString("base64")}</File>`);
    expect(await parseNotification(old)).toMatchObject({ type: "AT", sdiIdentifier: "26", nomeFile: "f.xml" });
  });
});

const url = process.env.DATABASE_URL ?? "postgres://sdi:sdi_dev_only@localhost:54320/sdi_channel";
const pool = new pg.Pool({ connectionString: url, max: 3, connectionTimeoutMillis: 1500 });
let dbReady = false;
try {
  await pool.query("select metadati_bytes from received_invoices limit 1");
  dbReady = true;
} catch {
  console.warn("[notifications-at-oneway.test] Postgres non disponibile o migrazione 0011 non applicata: test DB saltati");
}
afterAll(() => pool.end());

describe.skipIf(!dbReady)("AT e risposte one-way", () => {
  const app = Fastify();
  registerSdiReceiver(app, { pool, sdiEnv: "demo" });
  registerRicezioneFatture(app, { pool, sdiEnv: "demo" });
  const rnd = (n: number) => String(Math.floor(Math.random() * 10 ** n)).padStart(n, "0");

  async function setup(status: string) {
    const piva = rnd(11);
    const t = await pool.query("insert into tenants (partita_iva, denominazione) values ($1, 'T') returning id", [piva]);
    const sdiId = rnd(12);
    const nome = `IT${piva}_${randomUUID().slice(0, 5)}.xml.p7m`;
    const i = await pool.query(
      "insert into invoices (tenant_id, numero, data, nome_file, sdi_identifier, status) values ($1, 'N1', '2026-01-01', $2, $3, $4) returning id",
      [t.rows[0].id, nome, sdiId, status],
    );
    return { invoiceId: i.rows[0].id as string, sdiId, nome };
  }
  const post = (path: string, payload: string) => app.inject({ method: "POST", url: path, headers: { "content-type": "text/xml" }, payload });
  const send = (o: DemoNotificationOptions) => post(RICEZIONE_PATH, buildDemoNotificationSoap(o));

  it("AT dopo una mancata consegna: salvata in sdi_notifications, storico, risposta 200 senza corpo", async () => {
    const s = await setup("not_delivered");
    const res = await send({ tipo: "AT", sdiIdentifier: s.sdiId, nomeFile: s.nome });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("");
    const n = await pool.query("select type, destinatario from sdi_notifications where invoice_id = $1", [s.invoiceId]);
    expect(n.rows).toEqual([{ type: "AT", destinatario: "UFE7RT" }]);
    const h = await pool.query("select to_status, causale from invoice_status_history where invoice_id = $1", [s.invoiceId]);
    expect(h.rows[0].to_status).toBe("not_delivered");
    expect(h.rows[0].causale).toMatch(/Attestazione di avvenuta trasmissione/);
  });

  it("le 6 operazioni di TrasmissioneFatture e la AT rispondono senza busta SOAP", async () => {
    const s = await setup("sent");
    for (const tipo of ["RC", "NE", "DT"] as const) {
      const res = await send({ tipo, sdiIdentifier: s.sdiId, nomeFile: s.nome, messageId: `M-${tipo}` });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe("");
      expect(res.body).not.toContain("Envelope");
    }
    const s2 = await setup("sent");
    for (const tipo of ["NS", "MC"] as const) {
      const res = await send({ tipo, sdiIdentifier: s2.sdiId, nomeFile: s2.nome, messageId: `M-${tipo}` });
      expect([res.statusCode, res.body]).toEqual([200, ""]);
    }
    const se = await send({ tipo: "SE", sdiIdentifier: rnd(12), nomeFile: "IT1_1.xml" });
    expect([se.statusCode, se.body]).toEqual([200, ""]);
  });

  it("DT su ricezione-fatture: risposta senza corpo", async () => {
    const res = await post(RICEZIONE_FATTURE_PATH, buildDemoNotificationSoap({ tipo: "DT", sdiIdentifier: rnd(12), nomeFile: "IT1_2.xml" }));
    expect([res.statusCode, res.body]).toEqual([200, ""]);
  });
});
