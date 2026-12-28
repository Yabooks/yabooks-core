# Consolidated Balances

**Consolidated balances** combine the balances of a parent business and its subsidiaries and are the basis for consolidated financial statements.
Select the parent business, open **Balances** and switch the field **Ledger** to the **consolidated balances**. If there are no subsidiaries yet, choose **Set up...** there.

For each account you see

*  the **total** of these balances,
*  the **consolidation**, i.e. everything recorded in the consolidation ledger, and
*  the resulting balance of the **group**.

Click 📋 to open the transactions of an account in the selected period across all businesses included. Assets and expenses are positive if they have a debit balance; equity, liabilities and revenues are positive if they have a credit balance. The balances are calculated anew each time. Balance sheet accounts show the balance at the end of the period, revenue and expense accounts only show the movements within the period.

## The Consolidation Ledger
Consolidation entries are recorded in an *alternate ledger*, for example `Group`, so that the financial statements of the single business remain unchanged.
The consolidation ledger is created when you add the first subsidiary, and is registered with all businesses involved.

*  Entries such as the consolidation of capital, debts, income and expenses are usually recorded in the consolidation ledger of the **parent**.
*  Adjustments to uniform group accounting policies can be recorded in the consolidation ledger of the respective **subsidiary**.

Both are part of the column *Consolidation*. The system does not suggest consolidation entries; you need to determine them yourself.

### Example of an Initial Consolidation
A business acquires 80 % of a subsidiary for 500. The subsidiary's equity is 400, and there are no hidden reserves.
Record in the consolidation ledger of the parent:

*  Equity: debit `400`
*  Goodwill: debit `180`
*  Investment: credit `500`
*  Minority interests: credit `80`

This entry remains effective in the following years and must not be repeated.

### Switching Between Ledgers
With the field **Ledger** in the balances you can switch, for the same period, between

*  the **general ledger**, i.e. the financial statements of the single business,
*  an **alternate ledger**: the general ledger of the business *including* the records of the chosen ledger, and
*  the **consolidated balances**: the parent, all subsidiaries and the consolidation entries.

📋 shows the records of the chosen ledger, and marks those of the alternate ledger. Balances can only be reconciled in the general ledger.

## Adding a Subsidiary
Click **add subsidiary** and enter the following:

*  **Consolidation ledger**: the alternate ledger in which consolidation entries are recorded. Choose an existing one or **New ledger...** It cannot be changed afterwards. A business may have several consolidation ledgers, e.g. for different accounting standards.
*  **Owner** and **subsidiary**: first search for the organization that owns the business.
*  **Method**
   *  *Full consolidation*: 100 % of the balances are included. Record minority interests in the consolidation ledger.
   *  *Proportional consolidation*: only the share of the balances is included.
   *  *Equity method*: the balances are not included. Adjust the investment in the consolidation ledger.
*  **Share** in percent
*  **Consolidated from** and **until**: leave the end empty as long as the business belongs to the group.

You need permission to write both businesses. If a subsidiary has subsidiaries of its own in the consolidation ledger of the same name, these are included as well.

### Changes of the Share or Method
Enter the last day in the existing entry and add the subsidiary again from the day after with the new values. This keeps track of what applied in which period.
The entry that started most recently always counts for the balances, namely for all postings of the subsidiary.

### Acquisitions During the Year
Revenues and expenses from before the start of the consolidation are not part of the result of the period, but of the result carried forward.

### Leaving the Group
Enter the last day instead of deleting the entry. Balances until that day remain included, later postings do not.
Record the disposal of the assets and liabilities in the consolidation ledger. A note reminds you of it, and stays visible after recording the disposal.

## Account Numbers
Accounts are combined by **account number and type**, so use the same chart of accounts in all businesses.
If a number differs, enter the **group account number** of the account in **Accounts**.

Pay special attention to accounts of single customers and suppliers: the same number may stand for different suppliers in two businesses. Hover over an account to see which accounts it contains.

## Locking Periods
Each alternate ledger can have a lock of its own. This allows you to lock the financial statements of a business and still record consolidation entries afterwards.
An alternate ledger without a lock of its own follows the date *Locked until* of the business. When you add a subsidiary, the consolidation ledger automatically gets its own lock.

### Locking the Consolidation Ledger
Choose a date at **Locked until** and click **Lock**. This locks

*  the general ledger and the consolidation ledger of the parent, and
*  the general ledger and the consolidation ledger of all consolidated subsidiaries, or only until their last day in the group if they left.

Later locks remain unchanged. Businesses included by the equity method are not locked.
You need permission to lock periods in every business concerned. If it is missing in one of them, nothing is locked.
You are warned beforehand if there are unposted documents in the period.

Changing only *Locked until* of the parent business does not affect subsidiaries.

### Unlocking
**Unlock** only opens the consolidation ledger of the parent. The subsidiaries remain locked.

A subsidiary can be opened again even if the consolidation ledger is locked. You then get a warning, as this may change the consolidated balances.
To lock it again afterwards, lock the consolidation ledger once more with the same date.

### What Remains Possible After Locking
*  **Consolidations** can neither be changed, deleted nor added for the locked period. You can however let them end on the last locked day or later.
*  **Account number, group account number and type** of an account used in the locked period can still be changed after a warning. This also rearranges financial statements that are already finished.

To add a subsidiary retroactively, unlock the consolidation ledger first.

## Error Messages and Limitations
*  **permission to read the general ledger**: you need permission to read the general ledger of *all* businesses included. Partial sums are not shown.
*  **different currencies**: all businesses included currently have to use the same currency.
*  **included more than once**: a business is included directly as well as by another subsidiary. Remove one of the entries.
*  **ledger is locked**: the consolidation of a locked period cannot be changed. Unlock the consolidation ledger first.
