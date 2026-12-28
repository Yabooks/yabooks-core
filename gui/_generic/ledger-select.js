/**
 * drop-down to switch between the balances of a business (default ledger, or including one of its alternate ledgers) and
 * the consolidated balances of its group; shared by the balances and the consolidation page, which both handle the event
 * select({ consolidated: Boolean, ledger: String|null })
 */
const LedgerSelect = Vue.defineComponent( // eslint-disable-line no-unused-vars
{
    props:
    {
        ledgers: { type: Array, default: () => [] }, // alternate ledgers of the business
        consolidatedLedgers: { type: Array, default: () => [] }, // ledgers with subsidiaries to consolidate
        consolidated: { type: Boolean, default: false }, // whether consolidated balances are currently shown
        ledger: { type: String, default: null } // currently shown ledger, null for the default ledger
    },

    emits: [ "select" ],

    template: `
        <label class="date-field ledger-select">
            <span>{{ $filters.translate("balances.ledger") }}</span>
            <select :value="current" @change="change($event)">
                <optgroup :label="$filters.translate('balances.ledger.single')">
                    <option :value="key(false, null)">{{ $filters.translate("balances.ledger.default") }}</option>
                    <option v-for="name in ledgers" :key="name" :value="key(false, name)">{{ name }}</option>
                </optgroup>
                <optgroup :label="$filters.translate('balances.ledger.consolidated')">
                    <option v-for="name in consolidatedLedgers" :key="name" :value="key(true, name)">
                        {{ $filters.translate("balances.ledger.consolidated") }}<template v-if="consolidatedLedgers.length > 1">: {{ name }}</template>
                    </option>
                    <option v-if="!consolidatedLedgers.length" :value="key(true, null)">{{ $filters.translate("balances.ledger.set-up") }}</option>
                </optgroup>
            </select>
        </label>`,

    computed:
    {
        current()
        {
            const known = !this.consolidated || this.consolidatedLedgers.includes(this.ledger);
            return this.key(this.consolidated, known ? this.ledger : null);
        }
    },

    methods:
    {
        // ledgers may have any name, and the same one is offered for the business as well as for its group
        key(consolidated, ledger)
        {
            return JSON.stringify({ consolidated, ledger });
        },

        change(event)
        {
            const selection = JSON.parse(event.target.value);
            event.target.value = this.current; // stays consistent with the balances shown if the page is left
            this.$emit("select", selection);
        }
    }
});
