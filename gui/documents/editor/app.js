/* global filters, loadTranslations, GeneralTab, FinancialTab, LedgerTab, LinksTab, VersionsTab, CommentsTab, CostsTab */

// date inputs need YYYY-MM-DD; the API returns timestamps like 2025-03-01T00:00:00.000
const toDateOnly = (date) => typeof date === "string" && date.length >= 10 ? date.substring(0, 10) : (date ?? null);

let app = Vue.createApp(
{
    components: { GeneralTab, FinancialTab, LedgerTab, LinksTab, VersionsTab, CommentsTab, CostsTab },

    data()
    {
        return {
            tab: [ "comments", "links" ].includes(self.location.hash.substring(1)) ? self.location.hash.substring(1) : "general", // e.g. opened from a notification
            loaded: false,
            previewVersion: 0,
            mayAccessFile: true, // withdrawn for the classification of the document otherwise
            error: null,
            doc: { ledger_transactions: [], cost_transactions: [] },

            // reference data shared by all tabs, loaded once
            options: {
                currency: "EUR",
                accounts: [],
                tax_codes: [],
                cost_centers: [],
                assets: [],
                alternate_ledgers: []
            }
        };
    },

    async mounted()
    {
        try
        {
            const [ doc ] = await Promise.all([
                axios.get(`/api/v1/documents/${self.location.search.substring(1)}`),
                loadTranslations({ "code*": "documents.editor." })
            ]);

            doc.data.date = toDateOnly(doc.data.date);
            doc.data.ledger_transactions = doc.data.ledger_transactions ?? [];
            for(let tx of doc.data.ledger_transactions)
            {
                tx.posting_date = toDateOnly(tx.posting_date);
                tx.due_date = toDateOnly(tx.due_date);
            }

            doc.data.cost_transactions = doc.data.cost_transactions ?? [];
            for(let tx of doc.data.cost_transactions)
                tx.posting_date = toDateOnly(tx.posting_date);

            this.doc = doc.data;
            await Promise.all([ this.loadOptions(), this.checkFileAccess() ]);
        }
        catch(x)
        {
            console.error(x);
            this.error = x?.response?.data?.error || x?.message || x;
        }

        this.loaded = true;
    },

    methods:
    {
        async checkFileAccess()
        {
            const { classification, business } = this.doc;
            this.mayAccessFile = (await axios.post("/api/v1/permissions/check",
                { object: "classified-files", action: (classification || "restricted").replace(" ", "-"), business: business || "*" })).data.allowed;
        },

        async loadOptions()
        {
            const get = (url) => axios.get(url).then(res => res.data).catch(x => { console.error(x); return null; });
            const business = this.doc.business;

            const [ businessData, accounts, tax_codes, cost_centers, assets ] = await Promise.all([
                get(`/api/v1/businesses/${business}`),
                get(`/api/v1/businesses/${business}/ledger-accounts?limit=10000`),
                get("/api/v1/tax-codes?limit=10000"),
                get(`/api/v1/businesses/${business}/cost-centers?limit=10000`),
                get(`/api/v1/businesses/${business}/assets?limit=10000`)
            ]);

            this.options = {
                currency: businessData?.default_currency || "EUR",
                accounts: (accounts?.data ?? []).map(account => ({ ...account, description: `${account.display_number} ${account.display_name}` })),
                tax_codes: tax_codes?.data ?? [],
                cost_centers: (cost_centers?.data ?? []).map(center => ({ ...center, description: [ center.display_number, center.display_name ].filter(Boolean).join(" ") })),
                assets: assets?.data ?? [],
                alternate_ledgers: [ ...new Set((businessData?.alternate_ledgers ?? []).map(name => String(name).trim()).filter(Boolean)) ]
            };
        },

        back()
        {
            history.back();
        },

        selectTab(tab)
        {
            this.tab = tab;

            // on smaller screens the tabs are below the preview, so the selected one is brought into view
            if(matchMedia("(max-width: 1499px)").matches)
                this.$nextTick(() => document.querySelector("#tabs")?.scrollIntoView({ behavior: "smooth" }));
        },

        async save()
        {
            // records in an alternate ledger have to be assigned to one registered for the business
            if(this.doc.ledger_transactions.some(tx => typeof tx.alternate_ledger === "string" && !this.options.alternate_ledgers.includes(tx.alternate_ledger.trim())))
            {
                this.tab = "alternate";
                alert(this.$filters.translate("documents.editor.missing-alternate-ledger"));
                return;
            }

            // cost transactions have to be assigned to a cost center
            if((this.doc.cost_transactions ?? []).some(tx => !tx.cost_center))
            {
                this.tab = "costs";
                alert(this.$filters.translate("documents.editor.missing-cost-center"));
                return;
            }

            try
            {
                for(let tx of this.doc.ledger_transactions)
                    if(typeof tx.alternate_ledger === "string")
                        tx.alternate_ledger = tx.alternate_ledger.trim();

                await axios.patch(`/api/v1/documents/${this.doc._id}`, this.doc);
                alert(this.$filters.translate("documents.editor.saved"));
            }
            catch(x)
            {
                console.error(x);
                const detail = x?.response?.data?.details || x?.response?.data?.error || x?.response?.data?.message;
                alert(this.$filters.translate("documents.editor.save-failed") + (detail ? `\n${detail}` : ""));
            }
        }
    }
});

app.config.globalProperties.$filters = { ...filters };
app.mount("main");
