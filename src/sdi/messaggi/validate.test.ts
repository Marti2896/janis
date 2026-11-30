import { describe, expect, it } from "vitest";
import { buildDemoNotificationXml, type DemoNotificationType } from "./demo-notification.ts";
import { SCHEMA_V1_0, SCHEMA_V1_1, validateMessaggioXml } from "./validate.ts";

// Validazione XSD dei messaggi SdI: v1.1 con ricaduta sulla v1.0.

const at = () => buildDemoNotificationXml({ tipo: "AT", sdiIdentifier: "101", nomeFile: "IT01234567890_a.xml.p7m", messageId: "M9" });
/** Stesso messaggio nel formato v1.0: radice NotificaFileNonRecapitabile, senza HashFileOriginale. */
const nfnr = () =>
  at()
    .replaceAll("ns3:AttestazioneTrasmissioneFattura", "ns3:NotificaFileNonRecapitabile")
    .replace(/<HashFileOriginale>[^<]*<\/HashFileOriginale>/, "");

describe("validateMessaggioXml: AttestazioneTrasmissioneFattura (v1.1)", () => {
  it("AT completa: valida con la v1.1", async () => {
    const v = await validateMessaggioXml(at());
    expect(v).toMatchObject({ ok: true, errors: [], schema: SCHEMA_V1_1 });
  });

  it("AT senza HashFileOriginale: non valida", async () => {
    const v = await validateMessaggioXml(at().replace(/<HashFileOriginale>[^<]*<\/HashFileOriginale>/, ""));
    expect(v.ok).toBe(false);
    expect(v.schema).toBe(SCHEMA_V1_1);
    expect(v.errors.join(" ")).toMatch(/HashFileOriginale/);
  });

  it("AT senza MessageId: non valida", async () => {
    const v = await validateMessaggioXml(at().replace(/<MessageId>[^<]*<\/MessageId>/, ""));
    expect(v.ok).toBe(false);
    expect(v.errors.join(" ")).toMatch(/MessageId/);
  });

  it("AT con elemento sconosciuto: non valida", async () => {
    const v = await validateMessaggioXml(at().replace("<MessageId>", "<Extra>x</Extra><MessageId>"));
    expect(v.ok).toBe(false);
  });
});

describe("validateMessaggioXml: compatibilita' v1.0", () => {
  it("NotificaFileNonRecapitabile (formato v1.0): valida con la v1.0", async () => {
    expect(await validateMessaggioXml(nfnr())).toMatchObject({ ok: true, schema: SCHEMA_V1_0 });
  });

  it("NotificaFileNonRecapitabile con HashFileOriginale (campo solo v1.1): non valida", async () => {
    const xml = at().replaceAll("ns3:AttestazioneTrasmissioneFattura", "ns3:NotificaFileNonRecapitabile");
    expect((await validateMessaggioXml(xml)).ok).toBe(false);
  });

  it.each<DemoNotificationType>(["RC", "NS", "MC", "NE", "DT", "SE"])("%s: valida come prima", async (tipo) => {
    const v = await validateMessaggioXml(buildDemoNotificationXml({ tipo, sdiIdentifier: "102", nomeFile: "f.xml" }));
    expect(v).toMatchObject({ ok: true, errors: [] });
  });

  it("RC con codice destinatario di 7 caratteri: ammesso dalla v1.1", async () => {
    const xml = buildDemoNotificationXml({ tipo: "RC", sdiIdentifier: "103", nomeFile: "f.xml", destinatarioCodice: "ABCDEF1" });
    expect(await validateMessaggioXml(xml)).toMatchObject({ ok: true, schema: SCHEMA_V1_1 });
  });

  it("RC con codice destinatario di 8 caratteri: non valida", async () => {
    const xml = buildDemoNotificationXml({ tipo: "RC", sdiIdentifier: "104", nomeFile: "f.xml", destinatarioCodice: "ABCDEF12" });
    expect((await validateMessaggioXml(xml)).ok).toBe(false);
  });
});
