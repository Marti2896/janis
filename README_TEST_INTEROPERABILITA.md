# Test di interoperabilità SDICoop – Trasmissione (WST01–WST04)

Guida per eseguire a mano, uno alla volta, i casi del piano ufficiale (kit di test, `piano_test_interoperabilita_SDICoop.pdf`) mentre si segue la sessione dal portale **fatturapa.gov.it → Strumenti → Gestire il canale → Test di interoperabilità**.

Lo strumento è lo script `npm run sdi:wst`: genera il file fattura del caso, lo invia a SdI (servizio `SdIRiceviFile`) con **mutua autenticazione TLS** e stampa l'esito: `IdentificativoSdI` se SdI lo accetta, altrimenti il codice e il messaggio d'errore.

Le notifiche che arrivano dopo ogni invio WST passano dall'endpoint di ricezione già esistente. Per i casi di ricezione (WSR01–WSR05) vedi la sezione 5.

---

## 1. Preparazione (una volta sola)

### 1.1 Certificati

Dal kit di test servono **solo** questi file (gli altri sono per la produzione e non vanno usati ora):

| File | A cosa serve |
|---|---|
| `client.cer` | il NOSTRO certificato client: SdI ci riconosce con questo quando chiamiamo noi (formato DER: lo script lo converte da solo) |
| `client.key` | la chiave privata di `client.cer` |
| `caentrate.cer` | CA **"CA Agenzia delle Entrate"**: è quella che ha firmato il certificato server di `testservizi.fatturapa.it` (verificato con `openssl verify`) |
| `CAEntratetest.cer` | CA "CA Agenzia delle Entrate Test": indicata dal README del kit, la aggiungiamo per sicurezza |

> Attenzione: il certificato `testservizi.fatturapa.it.cer` del kit risulta emesso da **CA Agenzia delle Entrate** (`caentrate.cer`), non da `CAEntratetest.cer`. Con la sola `CAEntratetest.cer` la connessione TLS fallirebbe (`unable to get local issuer certificate`). Per questo in `SDI_CA_CERT_PATH` si mettono entrambe.

I file restano fuori dal repository, dove si vuole: lo script li legge dai percorsi indicati nelle variabili d'ambiente.

### 1.2 Variabili d'ambiente

Nel file `.env` della macchina che esegue i test (o esportate nella shell):

```sh
# Endpoint SdIRiceviFile di TEST (vedi nota "DA VERIFICARE" sotto)
SDI_DEMO_TRASMISSIONE_URL=https://testservizi.fatturapa.it/services/SdIRiceviFile

# Mutua TLS: percorsi assoluti sulla macchina che invia
SDI_CLIENT_CERT_PATH=/percorso/certificati-test-sdi/client.cer
SDI_CLIENT_KEY_PATH=/percorso/certificati-test-sdi/client.key
SDI_CA_CERT_PATH=/percorso/certificati-test-sdi/caentrate.cer,/percorso/certificati-test-sdi/CAEntratetest.cer

# Comodità per non ripeterli a ogni comando (facoltativi)
SDI_WST_PIVA_CEDENTE=01426620322
SDI_WST_PIVA_CESSIONARIO=<P.IVA reale di un'azienda, diversa dal cedente>
SDI_WST_CF_CESSIONARIO=<codice fiscale del cessionario per B2C/B2G>
```

> **DA VERIFICARE – endpoint.** L'host `testservizi.fatturapa.it` viene dal certificato server del kit; il path `/services/SdIRiceviFile` è quello standard del servizio SDICoop Trasmissione (nome del servizio nel WSDL `SdIRiceviFile_v1.0`), ma non è scritto nel kit. Controllare l'indirizzo esatto nelle *Specifiche tecniche SDICoop* o nella pagina del canale sul portale prima del primo invio. Se è diverso basta cambiare `SDI_DEMO_TRASMISSIONE_URL` (o passare `--url`).

Le stesse variabili valgono anche per gli invii fatti dall'applicazione (nuova fattura dalla dashboard o dall'API): se `SDI_CLIENT_CERT_PATH` e `SDI_CLIENT_KEY_PATH` sono impostate, l'invio usa la mutua TLS.

### 1.3 Controllo a secco

Prima di inviare davvero, verificare che certificati e file si carichino senza errori:

```sh
npm run sdi:wst -- --caso WST04 --piva-cessionario 01234567890 --dry-run
```

Deve stampare `Mutua TLS: si (...)` e il percorso del file generato, senza inviare nulla.

### 1.4 Dati che SdI controlla davvero

- **P.IVA del cedente** (`--piva-cedente`): la nostra, `01426620322` (quella del certificato client `SDI-01426620322`).
- **P.IVA del cessionario** (B2B): deve **esistere** in Anagrafe Tributaria e essere diversa da quella del cedente, altrimenti SdI scarta per un motivo diverso da quello del caso.
- **Codice fiscale del cessionario** (B2C / B2G): formalmente valido ed esistente.
- **NomeFile sempre nuovo**: lo script genera un `ProgressivoInvio` casuale a ogni lancio; un NomeFile già inviato viene scartato come duplicato.
- **B2G (FPA12)**: la firma digitale CAdES è obbligatoria e deve essere fatta con un certificato di firma **qualificato** (servono `--firma-cert` e `--firma-key` in PEM, oppure `--file` con un `.xml.p7m` già firmato, ad esempio con la smart card/firma remota). Un certificato non qualificato viene scartato. B2B e B2C partono come `.xml` non firmato (ammesso per FPR12).

---

## 2. I casi di test

Per ogni caso: lanciare il comando, annotare `NomeFile` e `IdentificativoSdI` stampati, poi seguire il file in **Flussi** sul portale.

Codici di uscita dello script: `0` accettato da SdI, `2` errore restituito da SdI o configurazione, `3` esito sconosciuto (rete/TLS/timeout: controllare **Flussi** prima di reinviare).

I codici destinatario per WST02 e WST03 sono quelli "fittizi" elencati nel portale in **Gestire il canale → Test di interoperabilità → Codici Destinatario** (7 caratteri per B2B/B2C, 6 per B2G).

### WST01 – Invio di un file fattura errato

Lo script genera una fattura con **data futura** (oggi + 30 giorni): corretta per lo schema XSD, quindi SdI la accetta in ingresso, poi la scarta in elaborazione.

```sh
# B2B
npm run sdi:wst -- --caso WST01 --ambito B2B --codice-destinatario <CODICE_FITTIZIO_7>
# B2C
npm run sdi:wst -- --caso WST01 --ambito B2C --codice-destinatario <CODICE_FITTIZIO_7> --cf-cessionario <CF>
# B2G (firma obbligatoria)
npm run sdi:wst -- --caso WST01 --ambito B2G --codice-destinatario <CODICE_FITTIZIO_6> --cf-cessionario <CF_ENTE> --firma-cert firma.pem --firma-key firma.key
```

Atteso a terminale: `ESITO: ACCETTATO da SdI` con `IdentificativoSdI`.
Atteso dopo, sull'endpoint di ricezione: **notifica di scarto** (NS) con errore 00403 (data futura). In Janis la fattura passa a "scartata".

### WST02 – File corretto, la fattura B2G va esitata

```sh
npm run sdi:wst -- --caso WST02 --ambito B2B --codice-destinatario <CODICE_FITTIZIO_7>
npm run sdi:wst -- --caso WST02 --ambito B2C --codice-destinatario <CODICE_FITTIZIO_7> --cf-cessionario <CF>
npm run sdi:wst -- --caso WST02 --ambito B2G --codice-destinatario <CODICE_FITTIZIO_6> --cf-cessionario <CF_ENTE> --firma-cert firma.pem --firma-key firma.key
```

Atteso a terminale: `IdentificativoSdI`.
Atteso dopo: **ricevuta di consegna** (RC) per tutti. Solo B2G: dal portale, **Flussi → Simulatore notifiche**, selezionare il file B2G inviato e simulare l'esito del committente: arriva la **notifica esito** (NE).

### WST03 – File corretto, la fattura B2G NON va esitata

Stessi comandi di WST02 con `--caso WST03`:

```sh
npm run sdi:wst -- --caso WST03 --ambito B2B --codice-destinatario <CODICE_FITTIZIO_7>
npm run sdi:wst -- --caso WST03 --ambito B2C --codice-destinatario <CODICE_FITTIZIO_7> --cf-cessionario <CF>
npm run sdi:wst -- --caso WST03 --ambito B2G --codice-destinatario <CODICE_FITTIZIO_6> --cf-cessionario <CF_ENTE> --firma-cert firma.pem --firma-key firma.key
```

Atteso: **ricevuta di consegna** (RC). Per la B2G **non** usare il simulatore esito: si attende la **notifica di decorrenza termini** (DT).

### WST04 – Codice destinatario di un canale inesistente

Il codice destinatario è già impostato dallo script: `XS0000` per B2G, `XS00001` per B2B/B2C.

```sh
npm run sdi:wst -- --caso WST04 --ambito B2B
npm run sdi:wst -- --caso WST04 --ambito B2C --cf-cessionario <CF>
npm run sdi:wst -- --caso WST04 --ambito B2G --cf-cessionario <CF_ENTE> --firma-cert firma.pem --firma-key firma.key
```

Atteso: B2B/B2C **notifica di impossibilità di recapito**; B2G **notifica di mancata consegna** (MC) e poi l'**attestazione di avvenuta trasmissione con impossibilità di recapito**.

---

## 3. Opzioni utili

| Opzione | Uso |
|---|---|
| `--file <percorso>` | invia un file già pronto (`.xml` o `.xml.p7m`) così com'è: utile per B2G firmato fuori da Janis o per ripetere un caso con un archivio |
| `--progressivo ABCDE` | forza il ProgressivoInvio (5 caratteri); di norma lasciarlo casuale |
| `--url <endpoint>` | endpoint diverso da `SDI_DEMO_TRASMISSIONE_URL` |
| `--out <cartella>` | dove salvare una copia del file inviato (default: cartella temporanea `janis-wst`) |
| `--dry-run` | genera e salva il file senza inviarlo |
| `--help` | elenco completo |

Lo script fa **un solo tentativo** (nessun retry automatico), per non rischiare un invio doppio durante il test.

## 4. Se qualcosa va storto

| Messaggio | Causa probabile |
|---|---|
| `ERRORE TLS_CONFIG ... non leggibile` | percorso sbagliato in una delle variabili `SDI_*_PATH` |
| `Errore di rete/TLS: UNABLE_TO_GET_ISSUER_CERT_LOCALLY` / `unable to get local issuer certificate` | manca `caentrate.cer` in `SDI_CA_CERT_PATH` |
| `Errore di rete/TLS: ... handshake failure` / `ECONNRESET` subito | SdI rifiuta il nostro certificato client: controllare che sia quello del canale in test e che il canale sia attivo sul portale |
| `ERRORE HTTP_404` | path dell'endpoint sbagliato (vedi nota DA VERIFICARE) |
| `ERRORE FAULT` | SdI ha rifiutato la busta SOAP: annotare il messaggio. Se riguarda l'allegato, il servizio potrebbe pretendere MTOM invece del base64 inline usato ora (rischio aperto, ADR 0003) |
| `ERRORE EI01` / `EI02` / `EI03` | errore di accoglienza SdI: file vuoto, servizio non disponibile o utente non abilitato |

---

## 5. Ricezione (WSR01–WSR05): come verificare lato Janis

### 5.1 Dove arriva la fattura

SdI consegna le fatture con l'operazione **`RiceviFatture`** del servizio **RicezioneFatture** (`RicezioneFatture_v1.0.wsdl`). La request contiene `IdentificativoSdI`, `NomeFile`, `File` (fattura `.xml` o `.xml.p7m` in base64) e il file metadati (`NomeFileMetadati` + `Metadati`, base64). Janis la accetta su **entrambi** gli endpoint, quindi funziona qualunque dei due sia stato registrato sul portale per la ricezione:

| Endpoint | Note |
|---|---|
| `/sdi/ricezione/ricezione-fatture` | endpoint dedicato al servizio RicezioneFatture (consigliato) |
| `/sdi/ricezione/trasmissione-fatture` | endpoint delle notifiche; riconosce anche la consegna di una fattura |

Nel Body SOAP sono riconosciuti `RiceviFatture` (anche `riceviFatture`) e `fileSdIConMetadati`, l'elemento di input definito dal WSDL. `IdentificativoSdI` è obbligatorio.

> `fileSdIAccoglienza` **non** è una consegna di fattura: è l'input dell'operazione `RiceviFile` di SdI, che chiamiamo noi quando trasmettiamo. Se arriva sugli endpoint di ricezione, la risposta è un Fault.

Cosa fa Janis alla ricezione:

1. se il file è `.p7m` verifica la firma CAdES-BES ed estrae l'XML;
2. valida l'XML con lo schema FatturaPA v1.2.4;
3. salva il file originale (byte per byte, con SHA-256) in `received_invoices`, insieme al file metadati se presente (`metadati_file_name`, `metadati_bytes`), e lo assegna all'account con la stessa P.IVA (o codice fiscale) del cessionario; se nessun account corrisponde resta "non assegnata" (visibile all'admin);
4. scrive `received_invoice.stored` in `audit_log`;
5. risponde a SdI con la response prevista dal WSDL, `rispostaRiceviFatture` con `<Esito>ER01</Esito>` (fattura ricevuta).

### Risposte alle notifiche (operazioni one-way)

Le operazioni di **TrasmissioneFatture** (`RicevutaConsegna`, `NotificaMancataConsegna`, `NotificaScarto`, `NotificaEsito`, `NotificaDecorrenzaTermini`, `AttestazioneTrasmissioneFattura`) e la `NotificaDecorrenzaTermini` di RicezioneFatture "non prevedono Response SOAP". Janis risponde **HTTP 200 con corpo vuoto**, senza busta SOAP. In caso di errore risponde con un SOAP Fault (HTTP 500).

L'elemento nel Body è riconosciuto sia con l'iniziale maiuscola (`RicevutaConsegna`) sia minuscola (`ricevutaConsegna`).

**AttestazioneTrasmissioneFattura** (tipo `AT`, solo flusso PA/FPA12) viene salvata in `sdi_notifications` e porta la fattura in "non consegnata", con la causale "Attestazione di avvenuta trasmissione con impossibilita' di recapito". Viene validato con l'XSD ufficiale `MessaggiTypes_v1.1.xsd` (in `src/sdi/messaggi/xsd/`), che lo definisce con `HashFileOriginale` e firma obbligatori. È accettato anche il nome v1.0 dello stesso messaggio, `NotificaFileNonRecapitabile`, validato con `MessaggiTypes_v1.0.xsd`.

Tutte le notifiche sono validate con la v1.1 e, se non passano, con la v1.0. Tra le due versioni cambiano solo l'attestazione e il `CodiceDestinatario` (6 caratteri in v1.0, 6–7 in v1.1); RC, NS, MC, NE, DT e SE sono identici.

```sql
select type, sdi_identifier, nome_file, destinatario, received_at from sdi_notifications where type = 'AT' order by received_at desc limit 10;
```

Se la firma non è valida, l'XML non rispetta lo schema o lo stesso `IdentificativoSdI` è già stato ricevuto, risponde con un **SOAP Fault** e scrive `received_invoice.rejected` in `audit_log` con il motivo.

> In `SDI_ENV=production` entrambi gli endpoint rispondono sempre Fault: i test si fanno con l'ambiente di test.

### 5.2 WSR01 – Ricezione di un file fattura (B2G, B2B, B2C)

Dal portale, **Gestire il canale → Test di interoperabilità → Simulatore Invio**: inviare una fattura B2B, una B2C e una B2G a uno dei codici destinatario "fittizi" del nostro canale (pagina **Codici Destinatario**). Annotare l'`IdentificativoSdI` mostrato in **Flussi**.

Controllo nel database:

```sql
-- La fattura ricevuta, cercata per IdentificativoSdI (quello mostrato in "Flussi")
select id, sdi_identifier, file_name, file_kind, cedente_denominazione, cessionario_piva, cessionario_cf,
       numero, data, importo_cents, stato, tenant_id, received_at
  from received_invoices
 where sdi_identifier = '<IdentificativoSdI>';

-- In alternativa per nome file (es. IT01234567890_abcde.xml o .xml.p7m)
select id, sdi_identifier, file_kind, stato, received_at from received_invoices where file_name = '<NomeFile>';

-- Ultime fatture ricevute
select sdi_identifier, file_name, file_kind, stato, received_at from received_invoices order by received_at desc limit 10;

-- Evento di audit della ricezione
select created_at, event, entity_id, detail from audit_log
 where event = 'received_invoice.stored' and detail->>'sdiIdentifier' = '<IdentificativoSdI>';

-- Rifiuti recenti (firma non valida, schema, duplicato, busta inattesa): il motivo è in detail
select created_at, event, entity_id, detail from audit_log
 where event in ('received_invoice.rejected', 'notification.rejected')
 order by created_at desc limit 10;
```

Atteso: una riga per ogni file inviato, `file_kind` = `p7m` per i file firmati (tipicamente B2G) e `xml` per gli altri, `stato` = `received` se la P.IVA/CF del cessionario corrisponde a un account (altrimenti `unassigned`). In dashboard la fattura compare in **Ricevute** (o tra le non assegnate per l'admin). Sul portale, in **Flussi**, il file risulta consegnato.

### 5.3 WSR02 / WSR03 – Esito committente errato (solo B2G)

Prerequisito: la fattura B2G ricevuta in WSR01 (cercarla con la query sopra e annotare `sdi_identifier`).

- **WSR02**: inviare a SdI una notifica di esito committente (EC) con XML **non conforme** al tracciato → atteso uno scarto esito con `<Esito>EN00</Esito>`.
- **WSR03**: inviare una notifica EC conforme ma **non ammissibile** (es. `IdentificativoSdI` inesistente o fattura già esitata) → atteso `<Esito>EN01</Esito>`.

Se lo scarto esito arriva come notifica sull'endpoint di ricezione, viene registrato sulla fattura ricevuta:

```sql
select n.received_at, n.type, n.esito, n.descrizione
  from sdi_notifications n join received_invoices r on r.id = n.received_invoice_id
 where r.sdi_identifier = '<IdentificativoSdI>' and n.type = 'SE';

select event, detail, recorded_at from received_invoice_history h
  join received_invoices r on r.id = h.received_invoice_id
 where r.sdi_identifier = '<IdentificativoSdI>' order by recorded_at;
```

> L'invio dell'esito committente (servizio `SdIRiceviNotifica`) non è ancora disponibile in Janis: per WSR02/WSR03 la notifica EC va inviata con uno strumento esterno.

### 5.4 WSR04 / WSR05 – Esito committente corretto su un lotto B2G

Input: dal **Simulatore Invio** una fattura B2G formata da un **lotto** di fatture. Verifica della ricezione come in WSR01; in più il lotto risulta con più documenti:

```sql
select sdi_identifier, file_name, documenti_count, numeri, importo_totale_cents
  from received_invoices where sdi_identifier = '<IdentificativoSdI>';
```

Atteso: `documenti_count` pari al numero di fatture del lotto e `numeri` con i loro numeri separati da `|`.

Poi si invia a SdI la notifica di esito committente (EC) conforme: **esito totale** (WSR04, tutte le fatture del lotto) o **esito parziale** (WSR05, una sola fattura). Il risultato si controlla sul portale: in **Flussi**, nel dettaglio del file, deve comparire la notifica di esito (NE). Anche qui l'invio dell'EC va fatto con uno strumento esterno (vedi nota sopra).
