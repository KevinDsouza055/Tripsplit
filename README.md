# TripSplit: setup

Static PWA (HTML/CSS/JS) + Supabase. No build step.

## 1. Supabase
1. Create a project at supabase.com.
2. **Authentication → Sign In / Providers → enable "Allow anonymous sign-ins".**
   (Friends just open the app and type a name, no email/password. Anonymous users still get a real, RLS-enforced identity.)
3. **SQL Editor → New query →** paste all of `schema.sql` → Run.
4. **SQL Editor → New query →** paste all of `migration_v2.sql` → Run after `schema.sql`.
5. **SQL Editor → New query →** paste all of `migration_v3.sql` → Run after `migration_v2.sql`.
6. **Project Settings → API:** copy the Project URL and the `anon` public key into `config.js`.

## 2. Run locally (optional)
```
npx serve .
```
Open the printed localhost URL.

## 3. Deploy (HTTPS is required for install, GPS and the service worker)
Pick one, all free:
- **Netlify:** drag the folder onto app.netlify.com/drop
- **Cloudflare Pages / Vercel:** upload or connect a repo, no build command, output dir = root
- **GitHub Pages:** push the folder, enable Pages

## 4. Use it
1. Open the URL on your phone → enter your name → **Create trip**.
2. Tap **Copy invite** (the Code chip) or **Share invite**. Friends open the link, enter a name, and tap Join.
3. Tap ＋ to add expenses (amount, one or more categories, cause, Group/Personal, optional 📍 location). Time is stamped by the server.
4. **Install:** Android Chrome → ⋮ → Install app. iPhone Safari → Share → Add to Home Screen.
5. On the home screen, choose **Enter**, **Report**, or **Leave** for a saved trip. Leaving removes your membership; shared trip data remains for other members, and you can rejoin with its code.
6. **Download PNG backup** saves the current tab (Group or Personal) as a PNG. **Download CSV** saves all expense rows visible to your account for use in a spreadsheet.
7. A trip's **Report** shows group totals, settlement, category-tag counts, and visible expense details. Personal expenses remain private; the report includes only your own personal entries.
8. Deleting a group expense sends a request for all current members to approve. Personal expenses can still be deleted directly.

## Security model
- Every table has Row Level Security. Only trip members can read a trip's data.
- Group expenses: any member can view/edit/delete. Personal expenses: visible and editable only by their owner.
- Clients can't forge `user_id` or `created_at` (column-level grants).
- Trip codes are 6 chars from a 32-char alphabet (~1 billion combos). Treat the code like a password: share it only with friends.
- The anon key in `config.js` is public by design.

## Limits to know
- Identity = the browser session. If a friend clears site data or switches phone, they rejoin with the code as a new member (old entries stay under their old name).
- Needs internet to save entries (the app shell loads offline, data doesn't).
