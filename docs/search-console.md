# Search Console setup (V3 plan, section 11)

I cannot connect it: it needs your Google account. Steps, about 15 minutes:

1. Open https://search.google.com/search-console and add a **Domain** property for `repo-sight.com` (covers `www` and all paths).
2. Verify with the DNS TXT record Google shows. Add it where the domain's DNS lives (Vercel DNS if the nameservers are Vercel's).
3. Sitemaps -> submit `https://www.repo-sight.com/sitemap.xml`. It is valid XML again on `Version3` (see below) and lists 63 URLs: 41 site pages,
   21 rule pages, and the new study article.
4. After 7 days, Performance -> Pages: list which of the URLs get impressions. Write less before reading this.
5. After the first study and rule pages go live, request indexing for `/rules/` and the study URL.
6. Do the same for Bing Webmaster Tools (import from Search Console, one click).

## Sitemap incident found on 11 December

On `Version3`, commit 5b9b45b ("Update sitemap.xml") replaced the whole file with a comment line and 19 rule URLs: no XML header, no `<urlset>`,
no home or language or learn pages. Production (`main`) was not affected, but the file would have been invalid on promotion and the CI SEO
gate would have failed. Restored from 768cee2 and regenerated with `node frontend/scripts/gen-rules.mjs`. Edit generated files by running the
generator, not by pasting into the GitHub web editor.
