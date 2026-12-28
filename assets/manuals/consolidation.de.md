# Konzernsalden

**Konzernsalden** fassen die Salden eines Mutterunternehmens und seiner Tochterunternehmen zusammen und bilden so die Grundlage für den Konzernabschluss.
Wähle das Mutterunternehmen aus, öffne **Salden** und wechsle beim Feld **Buch** zu den **Konzernsalden**. Gibt es noch keine Tochterunternehmen, wähle dort **Einrichten...**

Für jedes Konto siehst du

*  die **Summe** der Einzelsalden,
*  die **Konsolidierung**, also alle Buchungen im Konzernbuch, und
*  den **Konzernsaldo** als Ergebnis daraus.

Mit 📋 öffnest du die Buchungen eines Kontos im gewählten Zeitraum, und zwar über alle einbezogenen Unternehmen. Vermögen und Aufwendungen sind bei einem Sollsaldo positiv; Eigenkapital, Fremdkapital und Erträge bei einem Habensaldo. Die Salden werden bei jedem Aufruf neu berechnet. Bilanzkonten zeigen den Stand am Ende des Zeitraums, Erfolgskonten nur die Bewegungen innerhalb des Zeitraums.

## Das Konzernbuch
Konsolidierungsbuchungen werden in einem *alternativen Buch* erfasst, zum Beispiel `Konzern`. Der Einzelabschluss bleibt dadurch unverändert.
Das Konzernbuch wird beim Hinzufügen des ersten Tochterunternehmens angelegt und bei allen beteiligten Unternehmen eingetragen.

*  Buchungen wie Kapital-, Schulden- oder Aufwands- und Ertragskonsolidierung erfasst du üblicherweise im Konzernbuch des **Mutterunternehmens**.
*  Anpassungen an konzerneinheitliche Bewertungsmethoden kannst du im Konzernbuch des jeweiligen **Tochterunternehmens** erfassen.

Beides ist in der Spalte *Konsolidierung* enthalten. Das System schlägt keine Konsolidierungsbuchungen vor; diese sind von dir zu ermitteln.

### Beispiel einer Erstkonsolidierung
Ein Unternehmen erwirbt 80 % an einem Tochterunternehmen um 500. Dessen Eigenkapital beträgt 400, es gibt keine stillen Reserven.
Im Konzernbuch des Mutterunternehmens wird gebucht:

*  Eigenkapital: `400` im Soll
*  Firmenwert: `180` im Soll
*  Beteiligung: `500` im Haben
*  Fremde Anteile: `80` im Haben

Diese Buchung wirkt auch in den Folgejahren weiter und ist nicht zu wiederholen.

### Zwischen den Büchern wechseln
Mit dem Feld **Buch** in den Salden wechselst du bei gleichem Zeitraum zwischen

*  dem **Hauptbuch**, also dem Einzelabschluss,
*  einem **alternativen Buch**: Hauptbuch des Unternehmens *einschließlich* der Buchungen im gewählten Buch, und
*  den **Konzernsalden**: Mutterunternehmen, alle Tochterunternehmen und Konsolidierungsbuchungen.

📋 zeigt die Buchungen des gewählten Buchs, jene aus dem alternativen Buch sind gekennzeichnet. Salden lassen sich nur im Hauptbuch abstimmen.

## Tochterunternehmen hinzufügen
Klicke auf **Tochterunternehmen hinzufügen** und lege Folgendes fest:

*  **Konzernbuch**: Das alternative Buch, in dem die Konsolidierungsbuchungen erfasst werden. Wähle ein bestehendes oder **Neues Buch...** Es kann nachträglich nicht geändert werden. Ein Unternehmen kann mehrere Konzernbücher führen, etwa für unterschiedliche Rechnungslegungsstandards.
*  **Inhaber:in** und **Tochterunternehmen**: Suche zuerst die Organisation, der das Unternehmen gehört.
*  **Methode**
   *  *Vollkonsolidierung*: Die Salden werden zu 100 % übernommen. Fremde Anteile buchst du im Konzernbuch.
   *  *Quotenkonsolidierung*: Die Salden werden nur mit dem Anteil übernommen.
   *  *Equity-Methode*: Die Salden werden nicht übernommen. Den Beteiligungsansatz passt du im Konzernbuch an.
*  **Anteil** in Prozent
*  **Einbezogen ab** und **bis**: Das Enddatum bleibt leer, solange das Unternehmen zum Konzern gehört.

Du benötigst dafür das Schreibrecht für beide Unternehmen. Hat ein Tochterunternehmen selbst Tochterunternehmen im gleichnamigen Konzernbuch, werden diese ebenfalls einbezogen.

### Anteil oder Methode ändern sich
Trage beim bestehenden Eintrag den letzten Tag ein und füge das Tochterunternehmen ab dem Folgetag mit den neuen Werten erneut hinzu. So bleibt nachvollziehbar, was in welchem Zeitraum galt.
Für die Salden zählt stets der zuletzt begonnene Eintrag, und zwar für alle Buchungen des Tochterunternehmens.

### Erwerb während des Jahres
Erträge und Aufwendungen vor dem Beginn der Einbeziehung zählen nicht zum Ergebnis der Periode, sondern zum Ergebnisvortrag.

### Ausscheiden aus dem Konzern
Trage den letzten Tag ein, statt den Eintrag zu löschen. Die Salden bis zu diesem Tag bleiben enthalten, spätere Buchungen nicht.
Den Abgang der Vermögenswerte und Schulden erfasst du im Konzernbuch. Ein Hinweis erinnert dich daran, er bleibt auch nach der Buchung sichtbar.

## Kontonummern
Konten werden anhand von **Kontonummer und Kontoart** zusammengefasst. Verwende daher in allen Unternehmen denselben Kontenplan.
Weicht eine Nummer ab, trage beim Konto unter **Konten** die **Konzernkontonummer** ein.

Achte besonders auf Personenkonten: Dieselbe Nummer kann in zwei Unternehmen für unterschiedliche Lieferanten stehen. Fahre mit der Maus über ein Konto, um zu sehen, welche Konten darin enthalten sind.

## Perioden sperren
Jedes alternative Buch kann eine eigene Sperre haben. So kannst du den Einzelabschluss sperren und danach noch Konsolidierungsbuchungen erfassen.
Hat ein alternatives Buch keine eigene Sperre, gilt für dieses das Datum *Gesperrt bis* des Unternehmens. Beim Hinzufügen eines Tochterunternehmens erhält das Konzernbuch automatisch eine eigene Sperre.

### Das Konzernbuch sperren
Wähle unter **Gesperrt bis** ein Datum und klicke auf **Sperren**. Gesperrt werden dann

*  das Hauptbuch und das Konzernbuch des Mutterunternehmens und
*  das Hauptbuch und das Konzernbuch aller einbezogenen Tochterunternehmen, bei ausgeschiedenen nur bis zum letzten Tag im Konzern.

Spätere Sperren bleiben unverändert. Mit der Equity-Methode einbezogene Unternehmen werden nicht gesperrt.
Du benötigst in jedem betroffenen Unternehmen das Recht, Perioden zu sperren. Fehlt es in einem davon, wird nichts gesperrt.
Gibt es noch ungebuchte Belege in der Periode, wirst du zuvor gewarnt.

Wird nur *Gesperrt bis* des Mutterunternehmens geändert, hat das keine Auswirkung auf Tochterunternehmen.

### Entsperren
**Entsperren** öffnet nur das Konzernbuch des Mutterunternehmens. Die Tochterunternehmen bleiben gesperrt.

Ein Tochterunternehmen kann auch bei gesperrtem Konzernbuch wieder geöffnet werden. Du erhältst dann eine Warnung, weil sich die Konzernsalden dadurch ändern können.
Um es danach wieder zu sperren, sperre das Konzernbuch erneut mit demselben Datum.

### Was nach dem Sperren noch möglich ist
*  **Einbeziehungen** können für die gesperrte Periode weder geändert, gelöscht noch hinzugefügt werden. Du kannst sie aber mit dem letzten gesperrten Tag oder später enden lassen.
*  **Kontonummer, Konzernkontonummer und Kontoart** eines in der gesperrten Periode bebuchten Kontos kannst du nach einer Warnung weiterhin ändern. Auch bereits fertige Abschlüsse werden dann anders gegliedert.

Willst du ein Tochterunternehmen rückwirkend hinzufügen, ist zuerst das Konzernbuch zu entsperren.

## Fehlermeldungen und Einschränkungen
*  **Leserecht für das Hauptbuch**: Du benötigst das Leserecht für das Hauptbuch *aller* einbezogenen Unternehmen. Teilsummen werden nicht angezeigt.
*  **Unterschiedliche Währungen**: Alle einbezogenen Unternehmen müssen derzeit dieselbe Währung verwenden.
*  **Mehrfach einbezogen**: Ein Unternehmen ist sowohl direkt als auch über ein anderes Tochterunternehmen einbezogen. Entferne einen der beiden Einträge.
*  **Buch ist gesperrt**: Die Einbeziehung eines gesperrten Zeitraums kann nicht geändert werden. Entsperre zuerst das Konzernbuch.
