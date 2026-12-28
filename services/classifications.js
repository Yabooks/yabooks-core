// access to the files of documents by classification: everybody who may read (or write) documents may also access their files,
// unless the permission is withdrawn for the classification of the document or a lower one; the documents themselves and their
// ledger transactions stay visible, as balances would be wrong otherwise

const classifications = [ "official", "restricted", "confidential", "secret", "top secret" ]; // from lowest to highest
const DEFAULT_CLASSIFICATION = "restricted";

// area of the permission catalog, whose actions are the classifications
const CLASSIFIED_FILES = "classified-files";
const actionOf = (classification) => (classification || DEFAULT_CLASSIFICATION).replace(" ", "-");
const actions = classifications.map(actionOf);

/** the given action and those of all lower classifications, all of which are necessary */
const requiredActions = (action) => actions.slice(0, actions.indexOf(action) + 1);

// fields of a document needed for the checks below
const accessFields = [ "business", "classification", "owned_by" ];

/** whether a request may access the file of a document; apps may always access those of their own documents */
const mayAccessFile = async (req, doc) =>
    (req.auth?.app_id && String(doc.owned_by) === String(req.auth.app_id)) ||
    await req.permissions.isAllowed(req, actionOf(doc.classification), CLASSIFIED_FILES, doc.business ?? "*");

/** responds with 403 and throws "handled" unless the request may access the file of a document */
const requireFileAccess = async (req, doc, res) =>
{
    if(await mayAccessFile(req, doc))
        return;

    res.status(403).send({ error: "permission denied", details: `access to files classified as ${doc.classification || DEFAULT_CLASSIFICATION}` });
    throw "handled";
};

/** pipeline stages removing the thumbnails of documents of a business whose files the request may not access */
const hideThumbnailStages = async (req, business) =>
{
    const hidden = [];
    for(let classification of classifications)
        if(!await req.permissions.isAllowed(req, actionOf(classification), CLASSIFIED_FILES, business))
            hidden.push(classification);

    if(!hidden.length)
        return [];

    const conditions = [ { $in: [ { $ifNull: [ "$classification", DEFAULT_CLASSIFICATION ] }, hidden ] } ];
    if(req.auth?.app_id)
        conditions.push({ $ne: [ "$owned_by", new req.ObjectId(String(req.auth.app_id)) ] });
    return [ { $set: { thumbnail: { $cond: [ { $and: conditions }, "$$REMOVE", "$thumbnail" ] } } } ];
};

module.exports = { classifications, DEFAULT_CLASSIFICATION, CLASSIFIED_FILES, actions, requiredActions, accessFields, mayAccessFile, requireFileAccess, hideThumbnailStages };
