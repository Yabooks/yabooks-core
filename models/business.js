const mongoose = require("../services/connector.js"), path = require("node:path"), fs = require("node:fs").promises;
const { Identity } = require("./identity.js");
const registerAuditLog = require("../services/audit-log.js");

// business schema
const Business = mongoose.model("Business", (function()
{
    let schemaDefinition = (
    {
        owner: { type: mongoose.Schema.Types.ObjectId, ref: "Identity", required: true },
        name: { type: String, required: true },
        fictive: { type: Boolean, required: true, default: false }, // whether business should not be considered for tax and similar purposes
        default_currency: { type: String, default: "EUR", required: true }, // ISO 4217
        business_number: String,
        alternate_ledgers: [ String ],
        closing_month: Number,
        closing_day_of_month: Number,
        locked_until: Date, // postings up to and including this day are locked, see services/period-lock.js

        // locks of single alternate ledgers, which replace locked_until for them (no date: the ledger is open); alternate
        // ledgers that are not listed are locked until locked_until; only changed by the lock endpoint of alternate ledgers
        alternate_ledger_locks: { default: undefined, type: [ new mongoose.Schema(
        {
            ledger: { type: String, required: true },
            locked_until: Date
        }, { _id: false, id: false }) ] },

        canceled_at: Date
    });

    const methods = (
    {
        async getLogo()
        {
            try
            {
                let file = path.join(process.env.persistent_data_dir ?? "./data", "business_" + this._id);
                return await fs.readFile(file);
            }
            catch(x)
            {
                try
                {
                    let identity = await Identity.findOne({ _id: this.owner });
                    return await identity.getPicture();
                }
                catch(y)
                {
                    let file = path.join(__dirname, "../gui/people/organization.svg");
                    return await fs.readFile(file);
                }
            }
        },

        async setLogo(binary)
        {
            if(typeof binary !== "string" && !(binary instanceof Buffer))
                throw "logo binary must be either a string or buffer";

            let file = path.join(process.env.persistent_data_dir ?? "./data", "business_" + this._id);
            await fs.writeFile(file, binary);
        },

        async deleteLogo()
        {
            await fs.rm(path.join(process.env.persistent_data_dir ?? "./data", "business_" + this._id), { force: true });
        }
    });

    const schema = new mongoose.Schema(schemaDefinition, { id: false, autoIndex: false, methods });
    registerAuditLog(schema, "Business");
    return schema;
})());

module.exports = { Business };
