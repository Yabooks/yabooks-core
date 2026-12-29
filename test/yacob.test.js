const { withFiles } = require("../api/yacob.js");

// no model is configured for the tests, so accepted uploads are answered with 501
const ask = async (files) =>
{
    const form = new FormData();
    form.append("messages", JSON.stringify([ { role: "user", content: "hello" } ]));
    files.forEach((size, i) => form.append(`file_${i}`, new Blob([ Buffer.alloc(size) ], { type: "application/pdf" }), `${i}.pdf`));

    const res = await fetch(`${process.env.YABOOKS_TEST_URL}/api/v1/ask-yacob`, {
        method: "POST", headers: { authorization: `Bearer ${process.env.YABOOKS_TEST_ADMIN_TOKEN}` }, body: form });
    return res.status;
};

describe("files uploaded to YaCob", () =>
{
    test("several files are accepted, but not any number", async () =>
    {
        expect(await ask([ 10 ])).toBe(501);
        expect(await ask([ 10, 10 ])).toBe(501);
        expect(await ask(Array(11).fill(1))).toBe(400);
    });

    test("all files follow the text of the message", () =>
    {
        const pdf = { mimetype: "application/pdf", buffer: Buffer.from("a") }, png = { mimetype: "image/png", buffer: Buffer.from("b") };
        const text = { type: "text", text: "hello" };
        const files = [ { type: "file", data: pdf.buffer, mediaType: pdf.mimetype }, { type: "image", image: png.buffer, mediaType: png.mimetype } ];

        expect(withFiles("hello", [ pdf, png ])).toEqual([ text, ...files ]);
        expect(withFiles([ text ], [ pdf, png ])).toEqual([ text, ...files ]);
        expect(withFiles(undefined, [ pdf ])).toEqual([ files[0] ]);
    });
});
