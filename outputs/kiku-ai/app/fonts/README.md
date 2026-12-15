# Fonts

Both fonts are by Indian Type Foundry, distributed by Fontshare, and kept unmodified:

- `amulya-bold.woff2`: Amulya Bold, for display text. Source: https://www.fontshare.com/fonts/amulya
  (official download package, Fonts/WEB/fonts/Amulya-Bold.woff2).
- `synonym-regular.woff2`: Synonym Regular, for body and UI text. Source: https://www.fontshare.com/fonts/synonym
  (official download package, Fonts/WEB/fonts/Synonym-Regular.woff2).

License: ITF Free Font License 2.0, the same text in both packages, copied unchanged as
`ITF-FFL-LICENSE.txt`. Section 01 allows self-hosting the fonts for the licensee's own websites
and applications; they may not be offered to third parties as fonts (Section 02).

They are loaded with `next/font/local` in `app/layout.tsx`; `app/identity.css` maps them to
`--display` and `--sans`.
