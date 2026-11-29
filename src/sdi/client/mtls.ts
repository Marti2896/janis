import { createPrivateKey } from "node:crypto";
import { readFileSync } from "node:fs";
import { Agent, request as httpsRequest } from "node:https";
import type { IncomingMessage } from "node:http";

/**
 * Mutua autenticazione TLS verso i servizi SDICoop Trasmissione.
 * I file arrivano SOLO da variabili d'ambiente (percorsi diversi per macchina):
 * nessun percorso o certificato e' scritto nel codice.
 */
export interface MtlsPaths {
  /** Certificato client rilasciato da SdI (client.cer, DER o PEM). */
  certPath: string;
  /** Chiave privata del certificato client (client.key, PEM o DER). */
  keyPath: string;
  /** CA per validare il certificato server SdI (uno o piu' file). Vuoto = CA di sistema. */
  caPaths: string[];
}

export interface MtlsMaterial {
  cert: string;
  key: string;
  ca: string[];
}

/** Legge SDI_CLIENT_CERT_PATH, SDI_CLIENT_KEY_PATH, SDI_CA_CERT_PATH (lista separata da virgole). */
export function mtlsFromEnv(env: Record<string, string | undefined> = process.env): MtlsPaths | undefined {
  const certPath = env.SDI_CLIENT_CERT_PATH?.trim() ?? "";
  const keyPath = env.SDI_CLIENT_KEY_PATH?.trim() ?? "";
  if (!certPath || !keyPath) return undefined;
  const caPaths = (env.SDI_CA_CERT_PATH ?? "")
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return { certPath, keyPath, caPaths };
}

const isPem = (buf: Buffer) => buf.subarray(0, 64).toString("latin1").includes("-----BEGIN");

/** I .cer del kit SdI possono essere DER (binari): Node vuole PEM. */
export function certToPem(buf: Buffer): string {
  if (isPem(buf)) return buf.toString("utf8");
  const b64 = buf.toString("base64").replace(/(.{64})/g, "$1\n").replace(/\n$/, "");
  return `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;
}

export function keyToPem(buf: Buffer): string {
  if (isPem(buf)) return buf.toString("utf8");
  for (const type of ["pkcs8", "pkcs1"] as const) {
    try {
      return createPrivateKey({ key: buf, format: "der", type }).export({ format: "pem", type: "pkcs8" }).toString();
    } catch {
      // prova il formato successivo
    }
  }
  throw new Error("Chiave client non leggibile (attesi PEM, PKCS#8 DER o PKCS#1 DER)");
}

export function loadMtlsMaterial(
  paths: MtlsPaths,
  readFile: (path: string) => Buffer = (p) => readFileSync(p),
): MtlsMaterial {
  const read = (label: string, p: string) => {
    try {
      return readFile(p);
    } catch (err) {
      throw new Error(`${label} non leggibile (${p}): ${(err as Error).message}`);
    }
  };
  return {
    cert: certToPem(read("SDI_CLIENT_CERT_PATH", paths.certPath)),
    key: keyToPem(read("SDI_CLIENT_KEY_PATH", paths.keyPath)),
    ca: paths.caPaths.map((p) => certToPem(read("SDI_CA_CERT_PATH", p))),
  };
}

/** https.Agent con certificato client, chiave e CA; la verifica del server resta sempre attiva. */
export function createMtlsAgent(
  paths: MtlsPaths,
  readFile?: (path: string) => Buffer,
): Agent {
  const m = loadMtlsMaterial(paths, readFile);
  return new Agent({
    cert: m.cert,
    key: m.key,
    ...(m.ca.length ? { ca: m.ca } : {}),
    rejectUnauthorized: true,
    keepAlive: true,
  });
}

export type HttpsRequestFn = typeof httpsRequest;

function headersToRecord(h: RequestInit["headers"]): Record<string, string> {
  if (!h) return {};
  if (h instanceof Headers) return Object.fromEntries(h.entries());
  if (Array.isArray(h)) return Object.fromEntries(h);
  return { ...(h as Record<string, string>) };
}

/**
 * fetch minimale su node:https con l'Agent mTLS (il fetch nativo/undici non accetta un https.Agent).
 * Supporta quello che serve al client SOAP: metodo, header, corpo stringa/Buffer, signal.
 */
export function createMtlsFetch(agent: Agent, request: HttpsRequestFn = httpsRequest): typeof fetch {
  const mtlsFetch = (input: string | URL | Request, init: RequestInit = {}): Promise<Response> =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.protocol !== "https:") {
        reject(new Error(`mTLS richiede un endpoint https: ${url.protocol}`));
        return;
      }
      const body =
        init.body === undefined || init.body === null
          ? undefined
          : Buffer.isBuffer(init.body)
            ? init.body
            : Buffer.from(String(init.body), "utf8");
      const headers = headersToRecord(init.headers);
      if (body) headers["Content-Length"] = String(body.length);
      const signal = init.signal ?? undefined;
      if (signal?.aborted) {
        reject(signal.reason ?? new Error("aborted"));
        return;
      }
      const req = request(url, { method: init.method ?? "GET", headers, agent }, (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("error", reject);
        res.on("end", () => {
          const h = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) h.set(k, Array.isArray(v) ? v.join(", ") : v);
          }
          const status = res.statusCode ?? 0;
          const noBody = status === 204 || status === 304;
          resolve(new Response(noBody ? null : Buffer.concat(chunks), { status, statusText: res.statusMessage, headers: h }));
        });
      });
      req.on("error", reject);
      signal?.addEventListener("abort", () => req.destroy(signal.reason instanceof Error ? signal.reason : new Error("aborted")), { once: true });
      if (body) req.write(body);
      req.end();
    });
  return mtlsFetch as typeof fetch;
}
