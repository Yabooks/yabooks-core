/* global filters, loadTranslations */

// describes a warning of the API in the user's language, or by the (English) message of the API if its code is unknown
const describeWarning = (warning) =>
{
    // the parent business is not named if the user may not see it
    const code = `confirmation.${warning.code}${warning.code === "consolidation-locked" && !warning.parent ? ".unnamed" : ""}`;
    const text = filters.translate(code, null, warning.message);
    const values = {
        name: warning.business?.name ?? warning.parent?.name,
        account: [ warning.account?.display_number, warning.account?.display_name ].filter(Boolean).join(" "),
        number: warning.display_number,
        count: warning.count,
        ledger: warning.alternate_ledger,
        date: (warning.locked_until ?? warning.valid_to) && filters.formatDate((warning.locked_until ?? warning.valid_to) + "T00:00")
    };
    return text.replace(/\{(\w+)\}/g, (placeholder, key) => values[key] ?? placeholder);
};

/**
 * sends a request that the API may answer with warnings to be confirmed (status 409), and repeats it with force=true if the
 * user agrees
 * @param {(params: Object) => Promise} request sends the request with the given query parameters
 * @returns the response, or null if the user did not agree, in which case nothing was changed
 */
const withConfirmation = async (request) => // eslint-disable-line no-unused-vars
{
    try { return await request({}); }
    catch(x)
    {
        const warnings = x?.response?.status === 409 ? x.response.data?.warnings : null;
        if(!warnings)
            throw x;

        await loadTranslations({ "code*": "confirmation." });
        const text = warnings.map(warning => `\u26A0\uFE0F ${describeWarning(warning)}`).join("\n\n");
        return confirm(`${text}\n\n${filters.translate("confirmation.proceed")}`) ? await request({ force: true }) : null;
    }
};
