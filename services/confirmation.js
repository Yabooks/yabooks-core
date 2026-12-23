// Some changes are possible, but have consequences the user should be aware of (e.g. renumbering an account that was used in
// a locked period). They are refused with status 409 and a list of warnings unless the request is repeated with ?force=true,
// i.e. after the user confirmed. Forcing only overrules warnings, never missing permissions or period locks.

/**
 * responds with 409 and throws "handled" (which the api error handler ignores) if there are warnings and the request does
 * not force the change; to be called after checking permissions and before changing anything
 * @param {{ code: string, message: string }[]} warnings with further fields depending on the code
 */
function requireConfirmation(req, res, warnings)
{
    if(!warnings.length || req.query.force === "true")
        return;

    res.status(409).send({ error: "confirmation required", details: "repeat the request with ?force=true to proceed", warnings });
    throw "handled";
}

module.exports = { requireConfirmation };
