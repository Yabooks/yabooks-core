/* global TagsInput, SearchableDropdown, TaxCodeSelector, loadSession, getUserLanguage */

// The components of the package yabooks-app come with English texts only. This script, included after them, replaces these
// texts with the ones of the user's language; until they are loaded, the texts stay empty.
(function()
{
    const texts = Vue.reactive({ "add-tag": "", "search": "", "no-options": "", "is-tax-base": "" });

    const replaceTexts = (component, replacements) =>
    {
        for(let [ original, replacement ] of replacements)
            component.template = component.template.replace(original, replacement);
        component.computed = { ...component.computed, componentTexts: () => texts };
    };

    if(typeof TagsInput !== "undefined")
        replaceTexts(TagsInput, [ [ 'placeholder="Add a tag"', ':placeholder="componentTexts[\'add-tag\']"' ] ]);

    if(typeof SearchableDropdown !== "undefined")
        replaceTexts(SearchableDropdown, [
            [ ':placeholder="placeholder"', ':placeholder="placeholder === \'Search...\' ? componentTexts.search : placeholder"' ],
            [ "No options found", "{{ componentTexts['no-options'] }}" ]
        ]);

    if(typeof TaxCodeSelector !== "undefined")
        replaceTexts(TaxCodeSelector, [ [ 'title="is tax base"', ':title="componentTexts[\'is-tax-base\']"' ] ]);

    (async function()
    {
        const [ { data } ] = await Promise.all([ axios.get("/api/v1/translations?limit=1000&code*=components."), loadSession().catch(() => {}) ]);
        const language = getUserLanguage().split("-")[0];

        for(let key of Object.keys(texts))
        {
            const matches = data.data.filter(({ code }) => code === `components.${key}`);
            texts[key] = (matches.find(text => text.language === language) ?? matches.find(text => text.language === "en"))?.text ?? "";
        }
    })().catch(console.error);
})();
