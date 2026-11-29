// Test di interoperabilita' SDICoop Trasmissione (WST01-WST04): invio manuale, un caso alla volta.
// Istruzioni complete: README_TEST_INTEROPERABILITA.md
// Uso: npm run sdi:wst -- --caso WST01|WST02|WST03|WST04 [opzioni]   (--help per l'elenco)
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { mtlsFromEnv } from "../src/sdi/client/mtls.ts";
import { riceviFile, SDI_DEMO_TRASMISSIONE_URL_DEFAULT } from "../src/sdi/client/soap.ts";
import { buildFatturaXml } from "../src/sdi/fatturapa/build.ts";
import type { FatturaModel } from "../src/sdi/fatturapa/types.ts";
import { p7mName, signCadesBes } from "../src/sdi/sign/cades.ts";

const USAGE = `Uso: npm run sdi:wst -- --caso WST01|WST02|WST03|WST04 [opzioni]

  --caso              WST01 file errato (data futura) | WST02 corretto, da esitare |
                      WST03 corretto, da NON esitare | WST04 codice destinatario inesistente
  --ambito            B2B (default) | B2C | B2G
  --codice-destinatario  obbligatorio per WST01-03 (codici "fittizi" dal portale, sezione Codici Destinatario);
                      WST04: default XS0000 (B2G) / XS00001 (B2B, B2C)
  --piva-cedente      P.IVA del cedente/trasmittente (default env SDI_WST_PIVA_CEDENTE)
  --piva-cessionario  P.IVA del cessionario (B2B; default env SDI_WST_PIVA_CESSIONARIO)
  --cf-cessionario    codice fiscale del cessionario (B2C e B2G; default env SDI_WST_CF_CESSIONARIO)
  --progressivo       ProgressivoInvio, 5 caratteri (default casuale: il NomeFile deve essere nuovo a ogni invio)
  --firma-cert, --firma-key  PEM per la firma CAdES (obbligatoria per B2G; senza, B2B/B2C partono come .xml non firmato)
  --file              invia un file gia' pronto (.xml o .xml.p7m) cosi' com'e', ignorando la generazione
  --url               endpoint (default SDI_DEMO_TRASMISSIONE_URL, poi ${SDI_DEMO_TRASMISSIONE_URL_DEFAULT})
  --out               cartella dove salvare il file inviato (default cartella temporanea)
  --dry-run           genera e salva il file senza inviarlo`;

const { values } = parseArgs({
  options: {
    caso: { type: "string" },
    ambito: { type: "string", default: "B2B" },
    "codice-destinatario": { type: "string" },
    "piva-cedente": { type: "string" },
    "piva-cessionario": { type: "string" },
    "cf-cessionario": { type: "string" },
    progressivo: { type: "string" },
    "firma-cert": { type: "string" },
    "firma-key": { type: "string" },
    file: { type: "string" },
    url: { type: "string" },
    out: { type: "string" },
    "dry-run": { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
});

function fail(msg: string): never {
  console.error(`ERRORE: ${msg}\n\n${USAGE}`);
  process.exit(1);
}

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const CASI = ["WST01", "WST02", "WST03", "WST04"] as const;
type Caso = (typeof CASI)[number];
const caso = CASI.find((c) => c === values.caso?.toUpperCase()) as Caso | undefined;
if (!caso) fail("--caso mancante o non valido");
const ambito = (values.ambito ?? "B2B").toUpperCase();
if (!["B2B", "B2C", "B2G"].includes(ambito)) fail(`--ambito non valido: ${values.ambito}`);

const sede = { indirizzo: "Via di Prova 1", cap: "00100", comune: "Roma", provincia: "RM", nazione: "IT" };
const today = new Date();
const isoDate = (d: Date) => d.toISOString().slice(0, 10);

async function prepareFile(): Promise<{ nomeFile: string; file: Buffer }> {
  if (values.file) return { nomeFile: basename(values.file), file: readFileSync(values.file) };

  const pivaCedente = values["piva-cedente"] ?? process.env.SDI_WST_PIVA_CEDENTE;
  if (!pivaCedente) fail("--piva-cedente mancante (o SDI_WST_PIVA_CEDENTE)");
  const defaultCodice = caso === "WST04" ? (ambito === "B2G" ? "XS0000" : "XS00001") : undefined;
  const codiceDestinatario = values["codice-destinatario"] ?? defaultCodice;
  if (!codiceDestinatario) fail(`--codice-destinatario obbligatorio per ${caso} (codici fittizi dal portale)`);
  const pivaCessionario = values["piva-cessionario"] ?? process.env.SDI_WST_PIVA_CESSIONARIO;
  const cfCessionario = values["cf-cessionario"] ?? process.env.SDI_WST_CF_CESSIONARIO;
  if (ambito === "B2B" && !pivaCessionario) fail("B2B: --piva-cessionario obbligatoria");
  if (ambito !== "B2B" && !cfCessionario) fail(`${ambito}: --cf-cessionario obbligatorio`);

  const progressivo = values.progressivo ?? randomBytes(4).toString("hex").slice(0, 5).toUpperCase();
  // WST01: data fattura futura, scartata da SdI (controllo 00403) pur restando valida per lo schema.
  const data = caso === "WST01" ? isoDate(new Date(today.getTime() + 30 * 86400000)) : isoDate(today);

  const model: FatturaModel = {
    cedente: { idPaese: "IT", partitaIva: pivaCedente, denominazione: "Janis Test Interoperabilita", regimeFiscale: "RF01", sede },
    cessionario:
      ambito === "B2B"
        ? { idPaese: "IT", partitaIva: pivaCessionario, denominazione: "Cessionario di test", sede }
        : { codiceFiscale: cfCessionario, denominazione: ambito === "B2G" ? "Ente PA di test" : "Cliente privato di test", sede },
    codiceDestinatario,
    formato: ambito === "B2G" ? "FPA12" : "FPR12",
    progressivoInvio: progressivo,
    tipoDocumento: "TD01",
    data,
    numero: `${caso}-${progressivo}`,
    causale: `Test interoperabilita SDICoop ${caso} ${ambito}`,
    righe: [{ descrizione: `Prestazione di test ${caso}`, prezzoUnitarioCents: 10000, aliquotaBp: 2200 }],
    pagamento: { condizioni: "TP02", modalita: "MP05" },
  };
  const built = await buildFatturaXml(model);
  if (!built.ok) fail(`fattura non valida: ${built.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`);

  const certPath = values["firma-cert"];
  const keyPath = values["firma-key"];
  if (certPath && keyPath) {
    const p7m = await signCadesBes(built.xml, { certPem: readFileSync(certPath, "utf8"), keyPem: readFileSync(keyPath, "utf8") });
    return { nomeFile: p7mName(built.nomeFile), file: p7m };
  }
  if (ambito === "B2G") fail("B2G: la firma e' obbligatoria, servono --firma-cert e --firma-key (o --file con un .p7m gia' firmato)");
  return { nomeFile: built.nomeFile, file: Buffer.from(built.xml, "utf8") };
}

const { nomeFile, file } = await prepareFile();
const outDir = values.out ?? join(tmpdir(), "janis-wst");
mkdirSync(outDir, { recursive: true });
const saved = join(outDir, nomeFile);
writeFileSync(saved, file);

const url = values.url ?? (process.env.SDI_DEMO_TRASMISSIONE_URL || SDI_DEMO_TRASMISSIONE_URL_DEFAULT);
const tls = mtlsFromEnv();
console.log(`Caso:      ${caso} (${ambito})`);
console.log(`NomeFile:  ${nomeFile}`);
console.log(`File:      ${saved}`);
console.log(`Endpoint:  ${url}`);
console.log(`Mutua TLS: ${tls ? `si (cert ${tls.certPath}, CA ${tls.caPaths.length ? tls.caPaths.join(", ") : "di sistema"})` : "NO (SDI_CLIENT_CERT_PATH / SDI_CLIENT_KEY_PATH non impostate)"}`);

if (values["dry-run"]) {
  console.log("\n--dry-run: file generato, nessun invio.");
  process.exit(0);
}
if (!tls) fail("mutua TLS non configurata: imposta SDI_CLIENT_CERT_PATH, SDI_CLIENT_KEY_PATH e SDI_CA_CERT_PATH");

// Un solo tentativo: in un test manuale un retry automatico potrebbe produrre un duplicato.
function describeError(err: unknown): string {
  const e = err as { message?: string; code?: string; cause?: { message?: string; code?: string } };
  return [e.code, e.message, e.cause?.code, e.cause?.message].filter(Boolean).join(" - ") || String(err);
}
const r = await riceviFile(
  { nomeFile, p7m: file },
  {
    sdiEnv: "demo",
    trasmissioneUrl: url,
    tls,
    retry: { maxAttempts: 1, baseMs: 1, capMs: 1 },
    timeoutMs: 60000,
    onNetworkError: (err) => console.error(`Errore di rete/TLS: ${describeError(err)}`),
  },
);

console.log("");
if (r.status === "sent") {
  console.log(`ESITO: ACCETTATO da SdI`);
  console.log(`  IdentificativoSdI: ${r.identificativoSdi}`);
  if (r.dataOraRicezione) console.log(`  DataOraRicezione:  ${r.dataOraRicezione}`);
} else if (r.status === "send_error") {
  console.log(`ESITO: ERRORE ${r.codice}`);
  console.log(`  ${r.messaggio}`);
  process.exitCode = 2;
} else {
  console.log("ESITO: SCONOSCIUTO (nessuna risposta interpretabile: rete, TLS o timeout). Controllare la sezione Flussi del portale prima di reinviare.");
  process.exitCode = 3;
}
