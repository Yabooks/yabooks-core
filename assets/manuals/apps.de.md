# Apps

Apps erweitern YaBooks um neue Funktionen, z. B. Bankanbindung, Fakturierung, Lohnverrechnung, OCR, Steuererklärungen oder einen Kontenplan für dein Land.
Installierte Apps erscheinen als Kacheln auf dem [Startbildschirm](getting-started.de#der-startbildschirm) und arbeiten mit denselben Daten wie YaBooks selbst.

Öffne **App-Marktplatz** auf dem Startbildschirm, um alle registrierten Apps zu sehen und zu verwalten.

![Der App-Marktplatz](screenshots/de/apps.jpg)

## Registrierte Apps

Jede registrierte App zeigt ihren Namen, ob sie **installiert** ist (läuft auf diesem Server) oder **extern** (läuft anderswo und verbindet sich über die API), und wann sie registriert wurde.

* **Berechtigungen** öffnet die [Zugriffseinstellungen](settings.de#app-zugriff) der App.
* **entfernen** beendet die App und hebt ihre Registrierung auf.

> ⚠️ **Achtung:** Wird eine App entfernt, kann ihre Konfiguration verloren gehen: Ihre keinem Unternehmen zugeordneten Dokumente werden gelöscht.

Die Schaltflächen oben:

* **API-Dokumentation** – die interaktive Dokumentation der YaBooks-API, für Entwickler und zum Anbinden externer Apps.
* **zum App-Marktplatz** – der Marktplatz, in dem Apps erworben werden können.
* **neue App installieren** – siehe unten. Nur für Benutzer sichtbar, die Apps installieren dürfen.

## Eine App installieren

Klicke auf **neue App installieren** und wähle ein Verfahren:

| Verfahren | Wann verwenden |
| --- | --- |
| **Abo-Code** | Du hast eine App im Marktplatz erworben und einen Code erhalten. Gib den Code ein. |
| **ZIP-Archiv** | Du hast ein App-Paket erhalten (eine ZIP-Datei mit einer `package.json`). Ziehe es auf das Feld oder klicke, um es auszuwählen. Die App läuft auf diesem Server. |
| **API-Key** | Die App läuft anderswo (z. B. ein Clouddienst oder dein eigenes Skript). Gib einen Namen ein; YaBooks erzeugt einen API-Key, mit dem sich die App verbindet. |

Wähle dann die **Rolle**, mit der die App handelt, und ihren **Geltungsbereich** – ein einzelnes Unternehmen, *alle Unternehmen* oder *alles* – und klicke auf **Installieren**.
Die Rolle bestimmt, was die App darf; du kannst sie später unter [Einstellungen → App-Zugriff](settings.de#app-zugriff) verfeinern.

> 💡 **Tipp:** Gib Apps nur die Berechtigungen, die sie brauchen. Eine Banking-App etwa muss Dokumente lesen und schreiben und für die betreuten Unternehmen verbuchen dürfen, aber keine Benutzer verwalten.

### API-Keys

Beim Verbinden einer externen App mit einem API-Key wird der Key **nur einmal** angezeigt. Klicke auf **Kopieren**, hinterlege ihn in der Konfiguration der externen App und klicke auf **Fertig**. Geht der Key verloren, entferne die App und registriere sie neu.

## Startbefehle freigeben

Der Startbefehl einer App bestimmt, welches Programm mit den Rechten von YaBooks auf dem Server läuft. Eine App kann ihn und ihr Installationsverzeichnis deshalb nicht selbst ändern, sondern nur darum **ansuchen**:

1. Alle Administratorinnen und Administratoren erhalten eine Aufgabe in ihren [Benachrichtigungen](getting-started.de#benachrichtigungen). **öffnen** führt zum **App-Marktplatz**, wo die Anfrage unter *Angefragte Startbefehle* samt dem derzeitigen Befehl steht.
2. Prüfe dort **Befehl** und **Verzeichnis** und klicke auf **Freigeben** oder **Ablehnen**.
3. Die erste Entscheidung gilt für alle, die Aufgabe verschwindet bei allen anderen. Nach einer Freigabe wird die App sofort mit dem neuen Befehl (neu) gestartet; nach einer Ablehnung läuft sie unverändert weiter.

Fragt die App etwas anderes an, ersetzt das die bisherige Anfrage. Denselben abgelehnten Befehl kann sie nicht erneut anfragen; er bleibt im App-Marktplatz als *abgelehnt* sichtbar und kann dort nachträglich freigegeben werden.

> ⚠️ **Achtung:** Freigegeben wird der Befehl, nicht der Inhalt der Dateien, die er ausführt. Gib nur Befehle von Apps frei, denen du vertraust und deren Änderung du erwartest.

## Apps und deine Daten

* Apps können Belege, Buchungen, Benachrichtigungen und Aufgaben anlegen. Änderungen durch Apps werden im [Prüfprotokoll](settings.de#protokolle) mit dem Namen der App festgehalten.
* Apps können einander über [Aufträge](settings.de#auftrage) Arbeit übergeben.
* Von einer App bereitgestellte Steuercodes sind unter [Einstellungen → Steuercodes](taxes.de#steuercodes) gekennzeichnet.

## Verwandte Themen

* [Einstellungen → App-Zugriff](settings.de#app-zugriff)
* [YaCob AI](yacob.de)
