# First-visit and screen reader test (V3 plan, section 7)

I could not run this myself: it needs a screen reader and five people who have never seen REPO-SIGHT. This is the script.

## What a static read of the code already shows

* Window frames have `aria-label` and labelled close/minimize/maximize controls; the page has a skip link.
* The wallpaper text ("rack-01", "die.v") sits in an `aria-hidden` layer, so it should not be announced.
* Open question: the window title "home.mdx" is also the window's accessible name. A screen reader says "home.mdx", which means nothing to a
  new visitor. If testers say so, give the window a plain accessible name ("REPO-SIGHT home", "Scan report") and keep the file-style title visible.

## Screen reader test (30 minutes, you alone)

Tools: NVDA with Firefox or Chrome on Windows, or VoiceOver with Safari. Start at `https://www.repo-sight.com/`.
1. Tab from the top: is the first stop the skip link, and does it work?
2. Without looking, can you tell what the site does within 10 seconds of speech?
3. Is "home.mdx" announced, and does it make sense?
4. Paste a public GitHub URL and scan. Does the screen reader announce that the scan started and finished (live region)?
5. Reach the grade, the Fix First list and one "Explain this finding" button by keyboard only.
6. Open the `/rules/` page and one rule page: heading order, code examples readable.
7. Note every place you got stuck, with the exact text announced.

## First-time-user test (5 people, 10 minutes each)

Pick people who write code but have not seen the site: students, juniors. Do not explain anything. Ask them to think aloud.
1. Show the home page for 5 seconds, hide it, ask: "What does this site do?" Pass: 4 of 5 say something close to "checks code quality".
2. "Scan a repo you know." Record: time to first click, whether they find the URL box unaided, any hesitation at the desktop-style window.
3. After the report: "What is the first thing you would fix, and why?" Pass: they name something from Fix First.
4. "Would you come back, and when?" Record the answer in their words.
5. Ask them to find the badge. Record whether they find it and whether they would paste it in a README.
Count: how many hit a wall on the desktop metaphor. If 2 or more, plain page first, desktop second.
