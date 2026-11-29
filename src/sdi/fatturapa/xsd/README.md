# XSD FatturaPA FPR12

Fonti ufficiali (versione schema 1.2.4, in vigore dall'11 giugno 2026; sostituisce la 1.2.2):

- `Schema_VFPA12_v1.2.4.xsd`
  - Origine: pacchetto ufficiale FatturaPA v1.2.4 (Specifiche tecniche del formato FatturaPA V1.5).
    `Schema_VFPR12_v1.2.4.xsd` e identico byte per byte, quindi ne e versionata una sola copia.
  - SHA-256 originale: `0b238434b0ad24c4cfc543afd6d1adcabc5978cdeab0b4235b0bc72f748e7b31`
  - Unica modifica: `schemaLocation` dell'import xmldsig reso locale (`xmldsig-core-schema.xsd`) per validare senza rete.
  - SHA-256 della copia versionata: `bd46ea39077c565dfaf49bbbfff190800c86296f033d9309ad03cb4d5876f8f4`
  - Rispetto alla 1.2.2: stesso namespace (`.../docs/xsd/fatture/v1.2`), stessi campi e cardinalita;
    nuovi valori ammessi `TD29` (TipoDocumento), `RF20` e `RF21` (RegimeFiscale); il resto sono solo
    testi di documentazione aggiornati ai riferimenti del D.Lgs. 10/2026.
- `xmldsig-core-schema.xsd`
  - Origine: https://www.w3.org/TR/2002/REC-xmldsig-core-20020212/xmldsig-core-schema.xsd (non modificato)
  - SHA-256: `35cf8197da812c85e40d57891b35c94187569ed474a2dac813ce5090dafcd35c`

Lo schema ammette CodiceDestinatario di 6 o 7 caratteri (6 vale per la PA, FPA12); per FPR12 il
controllo dei 7 caratteri e in `validate.ts`.
