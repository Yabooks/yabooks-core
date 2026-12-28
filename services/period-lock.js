// Protects the ledger of locked periods (business.locked_until: posting dates up to and including that day are locked;
// alternate ledgers may have a lock of their own in business.alternate_ledger_locks, otherwise business.locked_until applies):
// - a posted document may only be altered if its GL signature for the locked period stays the same
// - a posted document holding ledger transactions from a locked period may neither be marked as unposted nor deleted
// - a document holding ledger transactions from a locked period may not be inserted or marked as posted
// The GL signature of a document is the total influence of its ledger transactions on the balance sheet, i.e. the sum of
// amounts per posting date, account and ledger, e.g. "2026-05-03|1235235-ab4-3255|-4000.12" (alternate ledgers get a fourth part).

// calendar day "YYYY-MM-DD" of a posting date as stored (midnight UTC, see toCalendarDay in models/document.js)
const toDay = (date) =>
{
    if(!date)
        return null;

    if(typeof date === "string")
        date = new Date(/(Z|[+-]\d\d:?\d\d)$/.test(date) || date.length <= 10 ? date : date + "Z");

    return isNaN(date) ? null : date.toISOString().slice(0, 10);
};

// locks of a business as { default: day or null, ledgers: Map of alternate ledger -> day or null }
const locksOf = (business) => (
{
    default: toDay(business?.locked_until),
    ledgers: new Map((business?.alternate_ledger_locks ?? []).map(lock => [ lock.ledger, toDay(lock.locked_until) ]))
});

// day until which a ledger is locked ("YYYY-MM-DD") or null; the default ledger if no alternate ledger is given; an alternate
// ledger listed with an empty date is explicitly open; a plain day (or null) as locks applies to all ledgers
const lockedUntilOf = (locks, alternate_ledger = null) =>
{
    if(!locks || typeof locks === "string")
        return locks || null;

    return alternate_ledger && locks.ledgers.has(alternate_ledger) ? locks.ledgers.get(alternate_ledger) : locks.default;
};

const toCents = (amount) => Math.round(parseFloat(amount?.$numberDecimal ?? amount?.toString() ?? "0") * 100);

// GL signature as map "day|account[|alternate ledger]" -> cents, without entries summing up to zero
const glSignature = (ledgerTransactions = []) =>
{
    const signature = new Map();

    for(let tx of ledgerTransactions ?? [])
    {
        const key = [ toDay(tx.posting_date), String(tx.account?._id ?? tx.account ?? ""), ...(tx.alternate_ledger ? [ tx.alternate_ledger ] : []) ].join("|");
        signature.set(key, (signature.get(key) ?? 0) + toCents(tx.amount));
    }

    for(let [ key, cents ] of signature)
        if(cents === 0)
            signature.delete(key);

    return signature;
};

// fields that make up the tax reports, apart from posting date, ledger and amounts
const TAX_FIELDS = [ "tax_code", "tax_code_base", "tax_sub_code", "tax_sub_code_base", "tax_percent", "business_partner_tax_number",
    "alternate_currency", "alternate_currency2" ];
const TAX_AMOUNTS = [ "amount", "alternate_currency_amount", "alternate_currency2_amount" ];

/**
 * everything tax reports show of a set of ledger transactions: a map from posting date, ledger and tax fields to the sums
 * of the amounts in all currencies, as text; ledger transactions without tax code are left out
 */
const taxSignature = (ledgerTransactions) =>
{
    const sums = new Map();
    for(let tx of ledgerTransactions ?? [])
    {
        if(![ "tax_code", "tax_code_base" ].some(field => tx[field]))
            continue;

        const values = TAX_FIELDS.map(field => field === "tax_percent" ? parseFloat(tx[field]?.toString() ?? "") || 0 : tx[field] || "");
        const key = JSON.stringify([ toDay(tx.posting_date), tx.alternate_ledger || "", ...values ]);
        const sum = sums.get(key) ?? TAX_AMOUNTS.map(() => 0);
        sums.set(key, sum.map((total, i) => total + toCents(tx[TAX_AMOUNTS[i]])));
    }
    return new Map([ ...sums ].filter(([ , sum ]) => sum.some(cents => cents !== 0)).map(([ key, sum ]) => [ key, sum.join("|") ]));
};

const formatEntry = (key, cents) => `${key}|${(cents / 100).toFixed(2)}`;

class PeriodLockError extends Error
{
    constructor(message, info) // info is added to the response, see badRequest() in services/sanitize.js
    {
        super(message);
        this.info = info;
        this.name = "PeriodLockError";
        this.statusCode = 403;
    }
}

// day until which the ledger of the first ledger transaction posted within a locked period is locked, or null if a (posted
// or unposted) document state holds no such ledger transactions
const findViolatedLock = (state, locks) =>
{
    for(let tx of state?.ledger_transactions ?? [])
    {
        const day = toDay(tx.posting_date), lockedUntil = lockedUntilOf(locks, tx.alternate_ledger);
        if(lockedUntil && (!day || day <= lockedUntil))
            return lockedUntil;
    }

    return null;
};

const holdsLockedTransactions = (state, locks) => findViolatedLock(state, locks) !== null;

// throws a PeriodLockError if changing a document from state `before` to state `after` violates the period lock;
// states are { business, posted, ledger_transactions } or null (document does not exist before / after the change);
// getLocks(business) resolves to the locks of the business (see locksOf), or a single day ("YYYY-MM-DD") or null for all ledgers
const assertChangeAllowed = async (before, after, getLocks) =>
{
    const locks = before?.business ? await getLocks(before.business) : null;
    const locksAfter = after?.business ? await getLocks(after.business) : null;

    const beforeLocked = before?.posted ? findViolatedLock(before, locks) : null;
    const afterLocked = after?.posted ? findViolatedLock(after, locksAfter) : null;

    if(!after)
    {
        if(beforeLocked)
            throw new PeriodLockError(`a posted document holding ledger transactions of a locked period (until ${beforeLocked}) cannot be deleted`);
        return;
    }

    if(!before || !before.posted)
    {
        if(afterLocked)
            throw new PeriodLockError(`a document holding ledger transactions of a locked period (until ${afterLocked}) cannot be ${before ? "marked as posted" : "inserted as posted"}`);
        return;
    }

    if(!after.posted)
    {
        if(beforeLocked)
            throw new PeriodLockError(`a posted document holding ledger transactions of a locked period (until ${beforeLocked}) cannot be marked as unposted`);
        return;
    }

    if(String(before.business) !== String(after.business))
    {
        if(beforeLocked || afterLocked)
            throw new PeriodLockError("a posted document holding ledger transactions of a locked period cannot be moved to another business");
        return;
    }

    // both posted within the same business: the GL signature of the locked period must not change
    const lockedPart = (signature) => new Map([ ...signature ].filter(([ key ]) =>
    {
        const [ day, _account, ...ledger ] = key.split("|"), lockedUntil = lockedUntilOf(locks, ledger.join("|"));
        return lockedUntil && (!day || day <= lockedUntil);
    }));
    const b = lockedPart(glSignature(before.ledger_transactions)), a = lockedPart(glSignature(after.ledger_transactions));

    const removed = [ ...b ].filter(([ key, cents ]) => a.get(key) !== cents).map(([ key, cents ]) => formatEntry(key, cents));
    const added = [ ...a ].filter(([ key, cents ]) => b.get(key) !== cents).map(([ key, cents ]) => formatEntry(key, cents));

    if(removed.length || added.length)
        throw new PeriodLockError(`the GL signature of a posted document cannot be changed for a locked period:` +
            (removed.length ? ` removed ${removed.join(", ")}` : "") + (added.length ? ` added ${added.join(", ")}` : ""));

    // tax reports of a locked period have been filed, so they must not change either
    const lockedTax = (transactions) => new Map([ ...taxSignature(transactions) ].filter(([ key ]) =>
    {
        const [ day, ledger ] = JSON.parse(key), lockedUntil = lockedUntilOf(locks, ledger);
        return lockedUntil && (!day || day <= lockedUntil);
    }));
    const taxBefore = lockedTax(before.ledger_transactions), taxAfter = lockedTax(after.ledger_transactions);
    if(taxBefore.size !== taxAfter.size || [ ...taxBefore ].some(([ key, sums ]) => taxAfter.get(key) !== sums))
        throw new PeriodLockError("tax codes, tax rates, tax numbers and foreign currency amounts of a posted document cannot be changed for a locked period");
};

// fields of a ledger transaction that make up the GL signature
const GL_FIELDS = [ "posting_date", "account", "amount", "alternate_ledger", ...TAX_FIELDS, ...TAX_AMOUNTS ];

// classifies an update path of a document: "whole" if it replaces posted, business or all ledger transactions,
// "partial" if it partially alters the GL signature relevant parts of ledger transactions, null if irrelevant
const classifyPath = (path) =>
{
    if([ "posted", "business", "ledger_transactions" ].includes(path))
        return "whole";

    const [ root, _position, field ] = path.split(".");
    if(root !== "ledger_transactions")
        return null;

    return !field || GL_FIELDS.includes(field) ? "partial" : null;
};

module.exports = { toDay, locksOf, lockedUntilOf, glSignature, holdsLockedTransactions, assertChangeAllowed, classifyPath, PeriodLockError };
