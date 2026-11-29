import { X509Certificate } from "node:crypto";
import { EventEmitter } from "node:events";
import { Agent } from "node:https";
import { describe, expect, it, vi } from "vitest";
import { generateTestCert } from "../sign/test-cert";
import { certToPem, createMtlsAgent, createMtlsFetch, mtlsFromEnv, type HttpsRequestFn } from "./mtls";
import { riceviFile, SOAP_ACTION } from "./soap";

const client = generateTestCert("SDI-TEST-CLIENT");
const ca = generateTestCert("CA Agenzia delle Entrate (finta)");
const caTest = generateTestCert("CA Agenzia delle Entrate Test (finta)");
// I .cer del kit SdI sono anche DER: client.cer e' binario.
const clientDer = Buffer.from(new X509Certificate(client.certPem).raw);

const files: Record<string, Buffer> = {
  "/cert/client.cer": clientDer,
  "/cert/client.key": Buffer.from(client.keyPem),
  "/cert/caentrate.cer": Buffer.from(ca.certPem),
  "/cert/CAEntratetest.cer": Buffer.from(new X509Certificate(caTest.certPem).raw),
};
const readFile = (p: string) => {
  const f = files[p];
  if (!f) throw new Error("ENOENT");
  return f;
};
const paths = { certPath: "/cert/client.cer", keyPath: "/cert/client.key", caPaths: ["/cert/caentrate.cer", "/cert/CAEntratetest.cer"] };
const samePem = (a: string, b: string) => new X509Certificate(a).fingerprint256 === new X509Certificate(b).fingerprint256;

const OK = `<soap:Envelope xmlns:soap="x"><soap:Body><types:rispostaSdIRiceviFile xmlns:types="t"><IdentificativoSdI>4242</IdentificativoSdI><DataOraRicezione>2026-11-29T10:00:00Z</DataOraRicezione></types:rispostaSdIRiceviFile></soap:Body></soap:Envelope>`;

/** Finto node:https.request: registra le opzioni e risponde con `status`/`body`. */
function fakeRequest(status: number, body: string) {
  const calls: { url: URL; opts: { method: string; headers: Record<string, string>; agent: Agent }; written: Buffer[] }[] = [];
  const fn = vi.fn((url: URL, opts: never, cb: (res: unknown) => void) => {
    const call = { url, opts, written: [] as Buffer[] };
    calls.push(call);
    const req = new EventEmitter() as EventEmitter & { write: (b: Buffer) => void; end: () => void; destroy: () => void };
    req.write = (b) => call.written.push(b);
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter() as EventEmitter & { statusCode: number; statusMessage: string; headers: Record<string, string> };
      res.statusCode = status;
      res.statusMessage = "OK";
      res.headers = { "content-type": "text/xml" };
      cb(res);
      queueMicrotask(() => {
        res.emit("data", Buffer.from(body));
        res.emit("end");
      });
    };
    return req;
  });
  return { fn: fn as unknown as HttpsRequestFn, calls };
}

describe("mtlsFromEnv", () => {
  it("legge i percorsi solo dalle variabili d'ambiente, CA multiple separate da virgola", () => {
    expect(
      mtlsFromEnv({ SDI_CLIENT_CERT_PATH: "/a/client.cer", SDI_CLIENT_KEY_PATH: "/a/client.key", SDI_CA_CERT_PATH: "/a/ca1.cer, /a/ca2.cer" }),
    ).toEqual({ certPath: "/a/client.cer", keyPath: "/a/client.key", caPaths: ["/a/ca1.cer", "/a/ca2.cer"] });
  });
  it("senza certificato o chiave non attiva la mutua TLS", () => {
    expect(mtlsFromEnv({})).toBeUndefined();
    expect(mtlsFromEnv({ SDI_CLIENT_CERT_PATH: "/a/client.cer" })).toBeUndefined();
  });
});

describe("createMtlsAgent", () => {
  it("costruisce l'Agent con certificato client, chiave e CA giusti (DER convertito in PEM)", () => {
    const agent = createMtlsAgent(paths, readFile);
    expect(agent).toBeInstanceOf(Agent);
    const o = agent.options as { cert: string; key: string; ca: string[]; rejectUnauthorized: boolean };
    expect(o.cert).toMatch(/^-----BEGIN CERTIFICATE-----/);
    expect(samePem(o.cert, client.certPem)).toBe(true);
    expect(o.key).toBe(client.keyPem);
    expect(o.ca).toHaveLength(2);
    expect(samePem(o.ca[0], ca.certPem)).toBe(true);
    expect(samePem(o.ca[1], caTest.certPem)).toBe(true);
    expect(o.rejectUnauthorized).toBe(true);
  });
  it("file mancante: errore che nomina la variabile", () => {
    expect(() => createMtlsAgent({ ...paths, keyPath: "/cert/nope.key" }, readFile)).toThrow(/SDI_CLIENT_KEY_PATH/);
  });
  it("certToPem lascia invariato un PEM", () => {
    expect(certToPem(Buffer.from(ca.certPem))).toBe(ca.certPem);
  });
});

describe("createMtlsFetch", () => {
  it("passa l'Agent mTLS alla richiesta https con metodo, header e corpo", async () => {
    const agent = createMtlsAgent(paths, readFile);
    const fake = fakeRequest(200, "ciao");
    const f = createMtlsFetch(agent, fake.fn);
    const res = await f("https://testservizi.example/services/SdIRiceviFile", {
      method: "POST",
      headers: { SOAPAction: "x" },
      body: "<a/>",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ciao");
    const c = fake.calls[0];
    expect(c.opts.agent).toBe(agent);
    expect(c.opts.method).toBe("POST");
    expect(c.opts.headers["Content-Length"]).toBe("4");
    expect(Buffer.concat(c.written).toString()).toBe("<a/>");
  });
  it("rifiuta un endpoint non https", async () => {
    const f = createMtlsFetch(createMtlsAgent(paths, readFile), fakeRequest(200, "").fn);
    await expect(f("http://x.local/ws", {})).rejects.toThrow(/https/);
  });
});

describe("riceviFile con mutua TLS", () => {
  it("con cfg.tls invia via Agent mTLS e legge l'IdentificativoSdI", async () => {
    const fake = fakeRequest(200, OK);
    // createMtlsAgent legge i file da disco: qui i percorsi puntano a file temporanei veri.
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "mtls-"));
    for (const [p, b] of Object.entries(files)) writeFileSync(join(dir, p.split("/").pop()!), b);
    const r = await riceviFile(
      { nomeFile: "IT01234567890_00001.xml", p7m: Buffer.from("<x/>") },
      {
        sdiEnv: "demo",
        trasmissioneUrl: "https://testservizi.example/services/SdIRiceviFile",
        tls: { certPath: join(dir, "client.cer"), keyPath: join(dir, "client.key"), caPaths: [join(dir, "caentrate.cer")] },
        httpsRequest: fake.fn,
        sleep: async () => {},
      },
    );
    expect(r).toEqual({ status: "sent", identificativoSdi: "4242", dataOraRicezione: "2026-11-29T10:00:00Z" });
    const c = fake.calls[0];
    expect(c.url.href).toBe("https://testservizi.example/services/SdIRiceviFile");
    expect(c.opts.headers.SOAPAction).toBe(`"${SOAP_ACTION}"`);
    const o = c.opts.agent.options as { cert: string; ca: string[] };
    expect(samePem(o.cert, client.certPem)).toBe(true);
    expect(samePem(o.ca[0], ca.certPem)).toBe(true);
  });
  it("certificati non leggibili: send_error TLS_CONFIG, nessuna richiesta", async () => {
    const fake = fakeRequest(200, OK);
    const r = await riceviFile(
      { nomeFile: "a.xml", p7m: Buffer.from("x") },
      { sdiEnv: "demo", trasmissioneUrl: "https://x", tls: { certPath: "/nope/c.cer", keyPath: "/nope/c.key", caPaths: [] }, httpsRequest: fake.fn },
    );
    expect(r).toMatchObject({ status: "send_error", codice: "TLS_CONFIG" });
    expect(fake.calls).toHaveLength(0);
  });
});
