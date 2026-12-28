const { PDFDocument, PDFName, PDFString } = require("pdf-lib");
const { api, ok, request, createUser, setupBusiness } = require("./support/helpers.js");

const admin = process.env.YABOOKS_TEST_ADMIN_TOKEN;
let business;
beforeAll(async () => { business = await setupBusiness("Versions"); });

const create = (posted = true, fields = {}) => business.post("2026-01-01", [ [ "expenses", 5 ], [ "bank", -5 ] ], { posted, ...fields });
const upload = async (doc, bytes, type) => expect((await request(admin, "PUT", `/api/v1/documents/${doc._id}/binary`, bytes, type)).status).toBe(200);
const versions = (doc) => ok("GET", `/api/v1/documents/${doc._id}/versions`);
const download = async (path) => Buffer.from(await (await fetch(process.env.YABOOKS_TEST_URL + path, { headers: { authorization: `Bearer ${admin}` } })).arrayBuffer());
const stroke = (y) => ({ points: [ { x: 1, y }, { x: 50, y } ], color: [ 255, 0, 0 ] });

// a pdf with a link
const createPdf = async () =>
{
    const pdf = await PDFDocument.create(), page = pdf.addPage([ 200, 200 ]);
    page.node.set(PDFName.of("Annots"), pdf.context.obj([ pdf.context.register(pdf.context.obj({ Type: "Annot", Subtype: "Link", Rect: [ 0, 0, 9, 9 ],
        A: { S: "URI", URI: PDFString.of("https://example.com/") } })) ]));
    return Buffer.from(await pdf.save());
};
const annotationTypes = async (bytes) =>
{
    const pdf = await PDFDocument.load(bytes);
    return pdf.getPage(0).node.Annots().asArray().map(ref => String(pdf.context.lookup(ref).get(PDFName.of("Subtype"))));
};

test("drawing on a posted receipt archives the original once per user, and keeps links", async () =>
{
    const doc = await create(), original = await createPdf(), path = `/api/v1/documents/${doc._id}/annotations`;
    await upload(doc, original, "application/pdf");

    for(let strokes of [ [ stroke(10) ], [ stroke(10), stroke(20) ] ])
        expect((await request(admin, "PUT", path, [ strokes ])).status).toBe(204);
    expect(await annotationTypes(await download(`/api/v1/documents/${doc._id}/binary`))).toEqual([ "/Link", "/Ink", "/Ink" ]);

    const [ version, ...others ] = await versions(doc);
    expect(others).toEqual([]);
    expect(version.size).toBe(original.length);
    expect((await download(`/api/v1/documents/${doc._id}/versions/${version._id}/binary`)).equals(original)).toBe(true);

    const other = await createUser([ [ `business::${business.id}`, "documents", "write" ] ]);
    expect((await request(other.token, "PUT", path, [ [] ])).status).toBe(204);
    expect(await versions(doc)).toHaveLength(2);
    expect(await annotationTypes(await download(`/api/v1/documents/${doc._id}/binary`))).toEqual([ "/Link" ]);

    await upload(doc, original, "application/pdf");
    expect((await request(admin, "PUT", path, [ [ stroke(10) ] ])).status).toBe(204);
    expect(await versions(doc)).toHaveLength(4);
});

test("drawing on a draft does not archive anything", async () =>
{
    const doc = await create(false);
    await upload(doc, await createPdf(), "application/pdf");
    expect((await request(admin, "PUT", `/api/v1/documents/${doc._id}/annotations`, [ [ stroke(10) ] ])).status).toBe(204);
    expect(await versions(doc)).toEqual([]);
});

test("versions can only be deleted as long as the document is not posted", async () =>
{
    const doc = await create();
    for(let text of [ "a", "b" ])
        await upload(doc, text, "text/plain");
    const [ { _id } ] = await versions(doc), path = `/api/v1/documents/${doc._id}/versions/${_id}`;

    expect((await api("DELETE", path)).status).toBe(409);
    await ok("PATCH", `/api/v1/documents/${doc._id}`, { posted: false });
    expect((await api("DELETE", path)).status).toBe(200);
    expect((await api("DELETE", path)).status).toBe(404);
    expect(await versions(doc)).toEqual([]);
});

test("files of more than 16 MB can be replaced", async () =>
{
    const doc = await create(), size = 17 * 1024 * 1024;
    for(let byte of [ 1, 2 ])
        await upload(doc, Buffer.alloc(size, byte), "application/octet-stream");
    const [ version ] = await versions(doc);
    expect(version.size).toBe(size);
    expect((await download(`/api/v1/documents/${doc._id}/versions/${version._id}/binary`)).equals(Buffer.alloc(size, 1))).toBe(true);
    await ok("DELETE", `/api/v1/documents/${doc._id}`);
    expect((await fetch(`${process.env.YABOOKS_TEST_URL}/api/v1/documents/${doc._id}/versions/${version._id}/binary`, { headers: { authorization: `Bearer ${admin}` } })).status).toBe(404);
});

test("writing to a posted sqlite document archives it, reading does not", async () =>
{
    const doc = await create(true, { mime_type: "application/x-sqlite3" });
    const sql = async (statement, results = false) => (await request(admin, "POST", `/api/v1/documents/${doc._id}/sqlite?results=${results}`, statement, "application/sql"));

    expect((await sql("create table t (a)")).status).toBe(200); // there was nothing to archive yet
    expect((await sql("insert into t values (1)")).body.changes).toBe(1);
    expect(await versions(doc)).toHaveLength(1);
    expect((await sql("select a from t", true)).body).toEqual([ { a: 1 } ]);
    expect((await sql("nonsense")).status).toBe(400);
    expect(await versions(doc)).toHaveLength(1);
    expect((await sql("delete from t returning a", true)).body).toEqual([ { a: 1 } ]);
    expect(await versions(doc)).toHaveLength(2);
});
