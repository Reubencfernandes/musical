# Kiku accounts

Kiku AI can sign people in with its own accounts (Google, Apple, or a link sent by email)
instead of only with Hugging Face. The accounts and each user's library live in a Supabase
project that you own. Until that project is configured, the app behaves exactly as before:
Hugging Face sign-in only.

## What changes for a user

| | Hugging Face sign-in | Kiku account |
| --- | --- | --- |
| Sign in with | Hugging Face | Google, Apple or an emailed link |
| Library is kept in | a private dataset in their Hugging Face account | the `library` bucket in your Supabase project, under their user id |
| Songs with ACE-Step 1.5 and YuE2-Turbo (Modal) | yes | yes |
| Sheet music, stems, lyrics, cover art, sharing on Explore, short or long ACE-Step 1 rewrites | yes, on their ZeroGPU allowance | only after they connect a Hugging Face account (the "Connect Hugging Face" button in the sidebar) |
| Stays signed in | up to 8 hours | 30 days from last use |

The last-but-one row is temporary: those features still call Hugging Face Spaces with the
user's own token. They stop needing Hugging Face once those engines move to Modal.

A Hugging Face user's existing library is untouched and still opens when they sign in with
Hugging Face. Nothing is copied between the two kinds of account yet.

## Set up the Supabase project

1. **Create a project** at supabase.com. Note its URL and its anon (publishable) key from
   Settings > API.
2. **Create the library bucket and its policies.** Open the SQL editor and run
   [`supabase/migrations/20261114000000_library.sql`](../supabase/migrations/20261114000000_library.sql).
   It makes a private `library` bucket where each signed-in user can only read and write the
   folder named by their own user id.
3. **Tell Supabase where the app lives.** In Authentication > URL Configuration set the Site
   URL to the app's address, and add `<app address>/auth/callback` to Redirect URLs
   (for local work also `http://localhost:3000/auth/callback`). Sign-in fails with
   "Sign-in didn't complete" if this address is missing.
4. **Turn on the sign-in methods** in Authentication > Sign In / Providers. The sign-in page
   only shows the ones that are on.
   - **Email**: on by default. Leave "Confirm email" on. Supabase's built-in mail sender is
     for testing only (a few messages an hour), so add your own SMTP sender under
     Authentication > Emails before real users arrive.
   - **Google**: create an OAuth client (type "Web application") in Google Cloud, with
     `https://<project ref>.supabase.co/auth/v1/callback` as an authorised redirect URI, and
     paste its client ID and secret into Supabase.
   - **Apple**: needs a paid Apple Developer account. Create a Services ID with
     `https://<project ref>.supabase.co/auth/v1/callback` as its return URL and a Sign in
     with Apple key, and enter them in Supabase. Apple's secret expires every six months.
5. **Give the app the two values** as environment variables and restart it:

   ```
   SUPABASE_URL=https://<project ref>.supabase.co
   SUPABASE_ANON_KEY=<anon or publishable key>
   ```

   Both are public by design. Never give the app the `service_role` key; it does not need it.

## How it works

- `lib/supabase.ts` talks to Supabase Auth from the server. `/auth/login?provider=google`
  (or `apple`) and `POST /auth/email` start a sign-in; Supabase returns to `/auth/callback`
  with a one-time code, which only the browser that started the flow can redeem (PKCE).
  An emailed link therefore has to be opened in the browser that asked for it.
- The session is the same sealed, HttpOnly `kiku-session` cookie as before (`lib/auth.ts`).
  For a Kiku account it holds the Supabase access token and refresh token; the server renews
  the access token when it has under a minute left. The refresh token never reaches the page.
- `GET /api/auth/token?for=library` hands the page the short-lived access token, and
  `lib/kiku-storage.ts` reads and writes the library with it. The storage policies, not the
  app, are what keep users apart.
- Native apps can send a Kiku account's access token as `Authorization: Bearer <token>`,
  the same way they send a Hugging Face token today.
- Signing in with Hugging Face while a Kiku account is signed in connects the two instead of
  switching accounts. The connection lasts as long as the Hugging Face token (up to 8 hours).

## Not done yet

- The Flutter app and the Chrome extension still sign in with Hugging Face only.
- Copying a Hugging Face library into a Kiku account.
- Explore and sharing for Kiku accounts without Hugging Face.
- Per-user limits on GPU use. Every Modal job is billed to you, and anyone who can sign in
  can start one.
