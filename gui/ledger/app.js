/* global getSelectedBusinessId, loadTranslations, filters */

// alternate ledger whose records are shown in addition to those of the default ledger, null for the default ledger only
const shownLedger = new URLSearchParams(self.location.search).get("ledger");
// whether the records of all businesses of a group are shown (see the consolidated balances); ledger is the consolidation ledger then
const isConsolidated = !!shownLedger && new URLSearchParams(self.location.search).has("consolidated");
const ledgerParam = shownLedger ? `&ledger=${encodeURIComponent(shownLedger)}` : ""; // keeps it when following links

let app = Vue.createApp(
{
    data()
    {
        return {
            records: [],
            total: 0, // number of records available, of which only a page is loaded
            isConsolidated,
            businesses: [], // of the group, if consolidated: { business, name, factor }
            tax_codes: [],
            error: null,
            session: null,
            business: null,
            accrual_accounts: [],
            transfer_accounts: [],
            menu: null, // open kebab menu: { record, top, right }
            dialog: null // open cancel or accrue dialog
        };
    },

    async mounted()
    {
        try
        {
            // the translations are needed even if there are no records to be shown, e.g. as no business is selected
            await loadTranslations({ "code*": "general-ledger." });
            await this.loadRecords();

            // load tax codes
            let res = await axios.get("/api/v1/tax-codes");
            this.tax_codes = res.data.data;
            this.$forceUpdate();
        }
        catch(x)
        {
            this.docs = [];

            await loadTranslations({ "code": "home.alerts.select-business" });
            this.error = this.$filters.translate("home.alerts.select-business");
        }
    },

    methods:
    {
        async loadRecords()
        {
            const business = await this.getBusinessId(), params = new URLSearchParams(self.location.search);
            params.delete("ledger"); // part of the path, all others are filters

            if(isConsolidated)
            {
                params.delete("consolidated");
                params.delete("business");
                if(!params.has("limit"))
                    params.set("limit", 1000);
            }

            const path = isConsolidated ? "consolidated-ledger" : "general-ledger";
            const res = await axios.get(`/api/v1/businesses/${business}/${path}${shownLedger ? `/${encodeURIComponent(shownLedger)}` : ""}?${params}`);
            this.records = res.data.data;
            this.total = res.data.total;
            this.businesses = res.data.businesses ?? [];
        },

        // business of the page: the one of the url (e.g. a subsidiary, coming from the records of a group), else the selected one
        async getBusinessId()
        {
            return new URLSearchParams(self.location.search).get("business") || await getSelectedBusinessId();
        },

        businessName(id)
        {
            return this.businesses.find(({ business }) => business === id)?.name;
        },

        toggleMenu(record, event)
        {
            if(this.menu?.record === record)
                return this.menu = null;

            // positioned fixed, as the table clips overflowing content
            const rect = event.currentTarget.getBoundingClientRect();
            this.menu = { record, top: rect.bottom + 4, right: document.documentElement.clientWidth - rect.right };
        },

        canCancel(record)
        {
            const tags = this.getTags(record);
            return !tags.includes("canceled") && !tags.includes("cancelation");
        },

        canAccrue(record)
        {
            const tags = this.getTags(record);
            return ![ "canceled", "cancelation", "accrual", "accrued" ].some(tag => tags.includes(tag));
        },

        // only records without open item allocations and accruals can be transferred
        canTransfer(record)
        {
            return !record.open_item_relations?.length && !record.accrual_of && !record.accrued_by?.length;
        },

        // "YYYY-MM-DD" of a posting date, which is stored without time zone
        toDay(date)
        {
            return date ? String(date).slice(0, 10) : null;
        },

        async loadBusinessSettings()
        {
            const business = await this.getBusinessId();
            const [ businessRes, accountsRes ] = await Promise.all([
                axios.get(`/api/v1/businesses/${business}`),
                axios.get(`/api/v1/businesses/${business}/ledger-accounts?tags=accruals`)
            ]);
            this.business = businessRes.data;
            this.accrual_accounts = accountsRes.data.data;
        },

        // first day after the lock of the record's ledger, or null if not locked; alternate ledgers without a lock of
        // their own are locked together with the default ledger
        firstUnlockedDay(record)
        {
            const lock = record.alternate_ledger && this.business?.alternate_ledger_locks?.find(lock => lock.ledger === record.alternate_ledger);
            const locked_until = lock ? lock.locked_until : this.business?.locked_until;
            if(!locked_until)
                return null;

            const day = new Date(this.toDay(locked_until) + "T00:00:00Z");
            day.setUTCDate(day.getUTCDate() + 1);
            return day.toISOString().slice(0, 10);
        },

        async openCancel(record)
        {
            this.menu = null;
            await this.loadBusinessSettings();

            // the whole posting (ledger transactions of the document with the same posting day and ledger) is canceled
            const doc = (await axios.get(`/api/v1/documents/${record.document_id}`)).data;
            const others = (doc.ledger_transactions ?? []).filter(tx => tx._id !== record._id &&
                this.toDay(tx.posting_date) === this.toDay(record.posting_date) && (tx.alternate_ledger ?? null) === (record.alternate_ledger ?? null));

            // suggest the original posting date, but not a locked one
            const min_date = this.firstUnlockedDay(record), original = this.toDay(record.posting_date);
            this.dialog = { type: "cancel", record, min_date, posting_date: min_date && min_date > original ? min_date : original,
                more: others.length };
        },

        async openAccrue(record)
        {
            this.menu = null;
            await this.loadBusinessSettings();

            // suggest a period of twelve months, starting with the month of the posting
            const from = this.toDay(record.posting_date).slice(0, 7);
            this.dialog = { type: "accrue", record, from, to: this.addMonths(from, 11),
                min_month: this.firstUnlockedDay(record)?.slice(0, 7), account: this.accrual_accounts[0]?._id };
        },

        async openTransfer(record)
        {
            this.menu = null;
            await this.loadBusinessSettings();

            const business = await this.getBusinessId();
            const accounts = (await axios.get(`/api/v1/businesses/${business}/ledger-accounts?limit=10000`)).data.data;
            this.transfer_accounts = accounts.filter(account => account._id !== record.account._id);

            // suggest today, but not a locked day
            const min_date = this.firstUnlockedDay(record), today = new Date().toLocaleDateString("sv"); // local "YYYY-MM-DD"
            this.dialog = { type: "transfer", record, min_date, posting_date: min_date && min_date > today ? min_date : today,
                account: null };
        },

        // "YYYY-MM" plus the given number of months
        addMonths(month, count)
        {
            if(!month)
                return null;

            const date = new Date(month + "-01T00:00:00Z");
            date.setUTCMonth(date.getUTCMonth() + count);
            return date.toISOString().slice(0, 7);
        },

        // the accrual period ends at least one month after it starts
        ensurePeriodEnd()
        {
            const earliest = this.addMonths(this.dialog.from, 1);
            if(earliest && (!this.dialog.to || this.dialog.to < earliest))
                this.dialog.to = earliest;
        },

        async submitDialog()
        {
            const { type, record } = this.dialog;
            if(type == "accrue" && !(this.dialog.to > this.dialog.from))
                return this.dialog.error = this.$filters.translate("general-ledger.accrue.period-too-short");

            const body = type == "cancel" ? { posting_date: this.dialog.posting_date } :
                type == "transfer" ? { account: this.dialog.account, posting_date: this.dialog.posting_date } :
                { account: this.dialog.account, from: this.dialog.from, to: this.dialog.to };

            try
            {
                this.dialog.busy = true;
                this.dialog.error = null;
                await axios.post(`/api/v1/documents/${record.document_id}/ledger-transactions/${record._id}/${type}`, body);
                this.dialog = null;
                await this.loadRecords();
            }
            catch(x)
            {
                this.dialog.error = x.response?.data?.error ?? x.message;
                this.dialog.busy = false;
            }
        },

        // tags describing a ledger transaction's open item status and its relations to other ledger transactions;
        // by convention, the ledger transaction holding an open item allocation is the payment, discount, transfer or
        // cancelation of the referenced ledger transaction, which in turn is paid, discounted, transferred or canceled
        getTags(record)
        {
            const num = (value) => parseFloat(value?.$numberDecimal ?? value ?? 0);
            const settled = { cancelation: "canceled", transfer: "transferred", discount: "discounted", payment: "paid" };
            const tags = new Set();

            if(record.account?.track_open_items && record.open_amount != null && Math.abs(num(record.open_amount)) >= .01)
                tags.add(Math.abs(num(record.open_amount) - num(record.amount)) < .01 ? "open" : "partly-open");

            // settlements that were canceled themselves (e.g. a payment) add up to zero and do not settle the record anymore
            const relations = record.open_item_relations ?? [];
            const settledAmount = (type) => relations.filter(relation => relation.type === type && !relation.allocated_by_this)
                .reduce((sum, relation) => sum + num(relation.amount), 0);

            for(let relation of relations)
                if(relation.allocated_by_this && settled[relation.type])
                    tags.add(relation.type);
                else if(settled[relation.type] && (relation.type === "cancelation" || Math.abs(settledAmount(relation.type)) >= .01))
                    tags.add(settled[relation.type]);

            // the ledger transaction holding accrual_of is an accrual of the (accrued) ledger transaction referenced there
            if(record.accrual_of)
                tags.add("accrual");

            if(record.accrued_by?.length)
                tags.add("accrued");

            const order = [ "open", "partly-open", "canceled", "transferred", "cancelation", "transfer", "discount", "payment", "paid", "discounted", "accrual", "accrued" ];
            return order.filter(tag => tags.has(tag));
        },

        // ledger transaction was canceled or transferred by another ledger transaction, or is a cancelation or transfer itself
        isStruck(record)
        {
            const tags = this.getTags(record);
            return [ "canceled", "transferred", "cancelation", "transfer" ].some(tag => tags.includes(tag));
        },

        getTaxCode(tax_code)
        {
            for(let tc of this.tax_codes)
                if(tc.code === tax_code)
                    return tc;

            return { code: tax_code, description: tax_code };
        },

        async goToAccount(record, id = record.account._id, business_partner_id = null)
        {
            let url = `/ledger/?business=${record.business ?? await this.getBusinessId()}&account._id=${id}${ledgerParam}`;
            if(business_partner_id)
                url += `&business_partner._id=${business_partner_id}`;
            self.location = url;
        },

        async goToDocument(record)
        {
            self.location = `/ledger/?business=${record.business ?? await this.getBusinessId()}&document_id=${record.document_id}${ledgerParam}`;
        },

        // general ledger query for the ledger transactions connected to a record by a tag, or null if the tag is no link:
        // accrual tags show the accrued ledger transaction and all of its accruals, open item tags show the record
        // together with the ledger transactions of the relations the tag stems from (e.g. all payments of a paid one)
        getTagQuery(record, tag)
        {
            if(tag == "accrual" || tag == "accrued")
            {
                const accrued = { $oid: record.accrual_of ?? record._id };
                return { $or: [ { _id: accrued }, { accrual_of: accrued } ] };
            }

            const settled = { canceled: "cancelation", transferred: "transfer", paid: "payment" };
            const allocated_by_this = !settled[tag], type = settled[tag] ?? tag;
            if(![ "cancelation", "transfer", "payment" ].includes(type))
                return null;

            const ids = (record.open_item_relations ?? [])
                .filter(relation => relation.type == type && relation.allocated_by_this == allocated_by_this)
                .map(relation => relation.ledger_transaction);

            return { _id: { $in: [ record._id, ...ids ].map(id => ({ $oid: id })) } };
        },

        async goToTag(record, tag)
        {
            const q = this.getTagQuery(record, tag);
            if(q)
                self.location = `/ledger/?business=${record.business ?? await this.getBusinessId()}&q=${encodeURIComponent(JSON.stringify(q))}${ledgerParam}`;
        },

        async goToAsset(id)
        {
            // TODO #11
        },

        async editDocument(id)
        {
            try
            {
                let editor = await axios.get(`/api/v1/documents/${id}/editor`);
                self.location = editor.data.url;
            }
            catch(x) { self.location = `/documents/editor/?${id}`; }
        },

        openQuickRecorder()
        {
            parent.document.app.openModal('/quick-recorder');
        }
    }
});

app.config.globalProperties.$filters = { ...filters };
const vm = app.mount("#table");

// close the kebab menu on any click outside of it and on escape, which also closes the dialog
document.addEventListener("click", () => vm.menu = null);
document.addEventListener("keydown", event =>
{
    if(event.key === "Escape")
        vm.menu = vm.dialog = null;
});
