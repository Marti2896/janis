import { readFileSync } from "node:fs";
import path from "node:path";
import { validateXML } from "xmllint-wasm";

const MSG_DIR = path.join(process.cwd(), "src/sdi/messaggi/xsd");
const DSIG_PATH = path.join(process.cwd(), "src/sdi/fatturapa/xsd/xmldsig-core-schema.xsd");
const DSIG_NAME = "xmldsig-core-schema.xsd";

/**
 * Le due versioni ufficiali di MessaggiTypes (stesso namespace). Differenze v1.0 -> v1.1:
 * NotificaFileNonRecapitabile diventa AttestazioneTrasmissioneFattura (con HashFileOriginale obbligatorio)
 * e CodiceDestinatario_Type passa da 6 a 6-7 caratteri. RC, NS, MC, NE, DT, SE sono identici.
 */
export const SCHEMA_V1_0 = "MessaggiTypes_v1.0.xsd";
export const SCHEMA_V1_1 = "MessaggiTypes_v1.1.xsd";
type SchemaName = typeof SCHEMA_V1_0 | typeof SCHEMA_V1_1;

const cache = new Map<string, string>();
function load(file: string, dir = MSG_DIR): string {
  let s = cache.get(file);
  if (s === undefined) {
    s = readFileSync(path.join(dir, file), "utf8");
    cache.set(file, s);
  }
  return s;
}

export interface MessageValidation {
  ok: boolean;
  errors: string[];
  /** Schema con cui il messaggio e' stato validato (o, se non valido, quello che ha dato gli errori). */
  schema: SchemaName;
}

async function validateWith(xml: string, schemaName: SchemaName): Promise<MessageValidation> {
  try {
    const res = await validateXML({
      xml: { fileName: "messaggio.xml", contents: xml },
      schema: { fileName: schemaName, contents: load(schemaName) },
      preload: [{ fileName: DSIG_NAME, contents: load(DSIG_NAME, path.dirname(DSIG_PATH)) }],
    });
    const errors = res.errors.map((e) => e.message.replace(/^Element '[^']*':\s*/, ""));
    return { ok: errors.length === 0, errors, schema: schemaName };
  } catch (err) {
    return { ok: false, errors: [(err as Error).message], schema: schemaName };
  }
}

/** Nome locale dell'elemento radice (senza prefisso), saltando prolog, commenti e PI. */
function rootLocalName(xml: string): string | null {
  const m = /<(?![?!])(?:[\w.-]+:)?([\w.-]+)/.exec(xml);
  return m ? m[1] : null;
}

/**
 * Valida un messaggio SdI (RC, NS, MC, NE, DT, SE, AT) senza rete.
 * - NotificaFileNonRecapitabile (nome v1.0 dell'attestazione) -> solo v1.0, dove e' definita.
 * - Tutto il resto -> v1.1; se fallisce si riprova con la v1.0 (ricaduta per i messaggi nel formato vecchio).
 *   Se fallisce anche la v1.0 si riportano gli errori della v1.1.
 */
export async function validateMessaggioXml(xml: string): Promise<MessageValidation> {
  if (rootLocalName(xml) === "NotificaFileNonRecapitabile") return validateWith(xml, SCHEMA_V1_0);
  const v11 = await validateWith(xml, SCHEMA_V1_1);
  if (v11.ok) return v11;
  const v10 = await validateWith(xml, SCHEMA_V1_0);
  return v10.ok ? v10 : v11;
}
