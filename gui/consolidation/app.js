/* global getSelectedBusinessId, getUserLanguage, filters, loadTranslations, IdentityPicker, LedgerSelect, withConfirmation, describeWarning */

const val = (amount) => parseFloat(amount?.$numberDecimal ?? amount ?? 0);
const isValidIsoDate = (str) => /^\d{4}-\d{2}-\d{2}$/.test(str ?? "") && !isNaN(new Date(str));
const isoDate = (year, month, day) => new Date(Date.UTC(year, month - 1, day)).toISOString().substring(0, 10);

// describes an error in the user's language, or by the (English) message of the API if its code is unknown
const messageOf = (x) =>
{
    const data = x?.response?.data;
    const message = [ data?.error || x?.message || String(x), data?.details ].filter(Boolean).join(": ");
    const code = data?.code ?? (data?.error === "permission denied" ? "permission-denied" : null);
    if(!code)
        return message;

    const values = { ...data, ledger: data.alternate_ledger, currencies: data.currencies?.join(", ") };
    for(let field of [ "locked_until", "valid_from", "valid_to" ])
        values[field] = data[field] && filters.formatDate(data[field] + "T00:00");
    return filters.translate(`consolidation.errors.${code}`, null, message).replace(/\{(\w+)\}/g, (placeholder, key) => values[key] ?? placeholder);
};

let app = Vue.createApp(
{
    components: { IdentityPicker, LedgerSelect },

    data()
    {
        return {
            business: null, // the parent business
            from: "",
            until: "",
            ledger: null, // selected consolidation ledger
            allConsolidations: [], // of all consolidation ledgers
            balances: [],
            members: [], // businesses included in the balances, the parent first
            warnings: [],
            currency: "EUR",
            lockDate: null,
            loading: false,
            loadCounter: 0,
            error: null,
            message: null,
            dialog: null // consolidation being added or edited
        };
    },

    computed:
    {
        consolidatedLedgers()
        {
            return [ ...new Set(this.allConsolidations.map(entry => entry.alternate_ledger)) ];
        },

        // consolidation ledgers in use, or all alternate ledgers as long as there are none
        ledgers()
        {
            return this.consolidatedLedgers.length ? this.consolidatedLedgers : this.business?.alternate_ledgers ?? [];
        },

        // ledgers offered for recording consolidation entries, the ones already used for it first
        selectableLedgers()
        {
            return [ ...new Set([ ...this.consolidatedLedgers, ...this.business?.alternate_ledgers ?? [] ]) ];
        },

        consolidations()
        {
            return this.allConsolidations.filter(entry => entry.alternate_ledger === this.ledger);
        },

        // a ledger without a lock of its own is locked together with the default ledger
        lockedUntil()
        {
            const lock = this.business?.alternate_ledger_locks?.find(lock => lock.ledger === this.ledger);
            return (lock ? lock.locked_until : this.business?.locked_until)?.substring(0, 10) ?? null;
        },

        accountTypes()
        {
            const types = [ "assets", "equity", "liabilities", "revenues", "expenses" ];
            return this.balances.some(row => row.type === "oci") ? [ ...types, "oci" ] : types;
        }
    },

    async mounted()
    {
        try
        {
            Promise.all([ "consolidation.", "balances.", "accounts.types.", "confirmation." ].map(code => loadTranslations({ "code*": code })))
                .then(() => this.$forceUpdate());

            addEventListener("keydown", event => { if(event.key === "Escape") this.dialog = null; });

            const id = await getSelectedBusinessId();
            if(!id) {
                await loadTranslations({ "code": "home.alerts.select-business" });
                throw this.$filters.translate("home.alerts.select-business");
            }

            await this.loadGroup(id);

            // use the period of the URL (e.g. after a reload or coming from the balances), otherwise the current business year
            const params = new URLSearchParams(self.location.search);
            if(isValidIsoDate(params.get("from")) && isValidIsoDate(params.get("until")))
                [ this.from, this.until ] = [ params.get("from"), params.get("until") ];
            else
            {
                const month = this.business.closing_month ?? 12, day = this.business.closing_day_of_month ?? 31, year = new Date().getFullYear();
                this.from = isoDate(year - 1, month, day + 1);
                this.until = isoDate(year, month, day);
            }

            this.ledger = this.ledgers.includes(params.get("ledger")) ? params.get("ledger") : this.ledgers[0] ?? null;
            await this.load();
        }
        catch(x)
        {
            alert(messageOf(x));
            history.back();
        }
    },

    methods:
    {
        // drafts are missing from the balances here, while they could not be posted anymore when locking
        describe(warning)
        {
            return describeWarning(warning.code === "unposted-documents" ? { ...warning, code: "unposted-documents.excluded" } : warning);
        },

        // the parent business with its locks, and its consolidations
        async loadGroup(id = this.business._id)
        {
            const [ business, consolidations ] = await Promise.all([
                axios.get(`/api/v1/businesses/${id}`),
                axios.get(`/api/v1/businesses/${id}/consolidations?limit=10000`)
            ]);
            this.business = business.data;
            this.allConsolidations = consolidations.data.data;
        },

        async load()
        {
            this.lockDate = this.lockedUntil ?? this.until;
            if(!this.consolidations.length || !isValidIsoDate(this.from) || !isValidIsoDate(this.until))
                return;

            const params = { from: this.from, until: this.until };
            history.replaceState(null, "", `?${new URLSearchParams({ ...params, ledger: this.ledger })}`);

            // ignore responses of requests that were overtaken by a newer selection
            const loadId = ++this.loadCounter;
            this.loading = true;

            try
            {
                const { data } = await axios.get(`/api/v1/businesses/${this.business._id}/consolidated-balances/${encodeURIComponent(this.ledger)}`, { params });
                if(loadId !== this.loadCounter)
                    return;

                this.balances = data.data;
                this.members = data.businesses.filter(member => member.included);
                this.warnings = data.warnings;
                this.currency = data.currency;
                this.error = null;
            }
            catch(x)
            {
                if(loadId !== this.loadCounter)
                    return;

                this.balances = this.warnings = [];
                this.error = messageOf(x);
            }
            finally
            {
                if(loadId === this.loadCounter)
                    this.loading = false;
            }
        },

        // sums up figures of rows per business, in total, of the consolidation ledger and consolidated; fields are the suffixes
        // of the figures to add: "" for the period, "_before" for the time before
        summarize(rows, suffixes)
        {
            const result = { members: {}, total: 0, adjustments: 0, balance: 0 };
            for(let row of rows)
                for(let suffix of suffixes)
                {
                    for(let field of [ "total", "adjustments", "balance" ])
                        result[field] += val(row[field + suffix]);
                    for(let share of row.businesses)
                        result.members[share.business] = (result.members[share.business] ?? 0) + val(share["balance" + suffix]);
                }
            return result;
        },

        // rows of the table for a type of accounts, including its sum; equity also shows the results
        rowsOf(type)
        {
            const isResult = (row) => [ "revenues", "expenses" ].includes(row.type);
            const suffixes = isResult({ type }) ? [ "" ] : [ "", "_before" ]; // balance sheet accounts are cumulative
            const accounts = this.balances.filter(row => row.type === type), results = this.balances.filter(isResult);

            const rows = accounts.map(row => ({
                label: `${row.display_number} ${row.display_name}`,
                accounts: row.businesses.map(share => `${this.members.find(member => member.business === share.business)?.name}: ` +
                    share.accounts.map(account => `${account.display_number} ${account.display_name}`).join(", ")).join("\n"),
                ...this.summarize([ row ], suffixes)
            }));

            if(type === "equity")
                rows.push(
                    { label: this.$filters.translate("consolidation.result-of-period"), ...this.summarize(results, [ "" ]) },
                    { label: this.$filters.translate("consolidation.result-carried-forward"), ...this.summarize(results, [ "_before" ]) });

            const sum = { members: {}, total: 0, adjustments: 0, balance: 0 };
            for(let row of rows)
            {
                for(let field of [ "total", "adjustments", "balance" ])
                    sum[field] += row[field];
                for(let [ business, amount ] of Object.entries(row.members))
                    sum.members[business] = (sum.members[business] ?? 0) + amount;
            }

            return [ ...rows, { label: this.$filters.translate("consolidation.sum"), sum: true, ...sum } ];
        },

        // signed amount (positive is debit), empty if zero
        format(amount)
        {
            return Math.abs(amount ?? 0) < .005 ? "" : this.$filters.formatNumber(amount, this.currency);
        },

        edit(entry)
        {
            this.message = null;
            this.dialog = entry ?
                { _id: entry._id, name: entry.subsidiary.name, method: entry.method, share: val(entry.share), valid_from: entry.valid_from, valid_to: entry.valid_to ?? null } :
                {
                    // the first ledger has to be chosen deliberately, as alternate ledgers may serve other purposes (e.g. taxes)
                    alternate_ledger: this.consolidations.length ? this.ledger : this.selectableLedgers.length ? null : "",
                    new_ledger: this.$filters.translate("consolidation.group"), owner: null, candidates: [], subsidiary: null, method: "full", share: 100, valid_from: this.from, valid_to: null
                };
        },

        // offers the businesses of the chosen person or organization as subsidiary
        async loadBusinessesOf(owner)
        {
            this.dialog.candidates = owner ? (await axios.get(`/api/v1/identities/${owner._id}/businesses`)).data.data
                .filter(candidate => candidate._id !== this.business._id) : [];
            this.dialog.subsidiary = this.dialog.candidates[0]?._id ?? null;
        },

        async save()
        {
            const { _id, alternate_ledger, new_ledger, subsidiary, method, share, valid_from, valid_to } = this.dialog;
            const fields = { method, share, valid_from, valid_to: valid_to || null };
            this.dialog.busy = true;
            this.dialog.error = null;

            try
            {
                if(_id)
                    await axios.patch(`/api/v1/consolidations/${_id}`, fields);
                else this.ledger = (await axios.post(`/api/v1/businesses/${this.business._id}/consolidations`, { alternate_ledger: alternate_ledger || new_ledger, subsidiary, ...fields })).data.alternate_ledger;

                this.dialog = null;
                await this.loadGroup();
                await this.load();
            }
            catch(x)
            {
                if(!this.dialog)
                    return this.error = messageOf(x);
                this.dialog.error = messageOf(x);
                this.dialog.busy = false;
            }
        },

        async remove(entry)
        {
            if(!confirm(this.$filters.translate("consolidation.delete-confirmation")))
                return;

            this.message = this.error = null;

            try
            {
                await axios.delete(`/api/v1/consolidations/${entry._id}`);
                await this.loadGroup();
                if(!this.consolidations.length)
                {
                    this.balances = this.warnings = [];
                    this.ledger = this.ledgers[0] ?? null;
                }
                await this.load();
            }
            catch(x) { this.error = messageOf(x); }
        },

        // locks the consolidation ledger, and thereby all subsidiaries, or unlocks it if no date is given
        async setLock(locked_until)
        {
            this.message = this.error = null;

            try
            {
                const res = await withConfirmation(params => axios.put(
                    `/api/v1/businesses/${this.business._id}/alternate-ledgers/${encodeURIComponent(this.ledger)}/lock`, { locked_until }, { params }));
                if(!res)
                    return;

                await this.loadGroup();
                this.lockDate = this.lockedUntil ?? this.until;

                const locked = res.data.locked.map(entry => `${entry.name} (${this.$filters.formatDate(entry.until + "T00:00")})`).join(", ");
                this.message = locked ? this.$filters.translate("consolidation.locked").replace("{businesses}", locked) : this.$filters.translate("consolidation.lock-changed");
            }
            catch(x) { this.error = messageOf(x); }
        },

        // shows another group, or the balances of the parent business alone for the same period
        selectLedger({ consolidated, ledger })
        {
            if(!consolidated)
                return self.location = `/balances/?${new URLSearchParams({ from: this.from, until: this.until, ...(ledger && { ledger }) })}`;

            this.ledger = ledger ?? this.ledger;
            this.message = null;
            this.load();
        },

        openHelp()
        {
            self.location = `/manuals/consolidation.${getUserLanguage().startsWith("de") ? "de" : "en"}`;
        },

        print()
        {
            window.print();
        }
    }
});

app.config.globalProperties.$filters = { ...filters };
app.mount("#app");
