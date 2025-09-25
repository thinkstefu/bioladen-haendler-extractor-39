# Bioladen.de – Großstadt-PLZ-Scraper

- Läuft **nacheinander** durch PLZ aus `./data/plz_cities.txt` (eine je Zeile, `#` als Kommentar).
- Alternativ: Setze `useKvPlz=true`, dann lädt der Actor die Datei **plz_cities.txt** aus dem **KeyValueStore**.
- Befüllt PLZ-Feld, wählt Radius, startet Suche, extrahiert **Listen- und Detailinfos**.
- **Memory** 1024 MB, **MaxConcurrency** 1.

## Input-Beispiel
```json
{
  "radiusKm": 25,
  "deduplicateBy": "detailUrl",
  "maxConcurrency": 1,
  "useKvPlz": false
}
```

## Datei erweitern
- `./data/plz_cities.txt` im Repository ergänzen **oder**
- im Run `Key-Value Store` → Schlüssel `plz_cities.txt` hochladen (eine PLZ pro Zeile).
