# GEO report: Acme (en-GB)
Captures 3, prompts 2, runs per prompt 1-2, engines chatgpt, 2026-12-10 to 2026-12-12.
Prompts in the config with no capture: "cheapest client portal for freelancers".

## Brand status
| Prompt | Runs | Brand cited | Brand named | Brand pages retrieved |
|---|---|---|---|---|
| best project management tool for small agencies | 2 | 1 | 1 | 1 |
| acme vs rival for agencies | 1 | 0 | 1 | ? |

## Fan-out queries
| Query | Prompts | Runs |
|---|---|---|
| best project management tool small agency 2026 | 1 | 2 |
| project tool client portal agency | 1 | 1 |

## Domains
| Domain | Kind | Seen | Cited | Cited share | Names brand | Names competitor |
|---|---|---|---|---|---|---|
| reviews.example | third | 2 | 2 | 100% | no | yes |
| agencyblog.example | third | 2 | 1 | 50% | yes | yes |
| acme.example | brand | 1 | 1 | 100% | ? | ? |
| rival.example | competitor | 1 | 1 | 100% | no | yes |
| reddit.com | third | 1 | 0 | 0% | ? | ? |

## Cited against dropped (brand pages excluded)
Too few pages for a pattern (cited 3, dropped 0; 10 each needed). Pages:
| Page | Group | Format | Words |
|---|---|---|---|
| reviews.example/best-tools | cited | listicle | 51 |
| rival.example/pricing | cited | product | 6 |
| agencyblog.example/acme-vs-rival | cited | comparison | 39 |

## Placement targets
| Page | Cited | Retrieved | Competitors named |
|---|---|---|---|
| reviews.example/best-tools | 2 | 2 | Rival, Northwind |

## Not fetched
not_fetched_yet 1, robots 1.

## AI crawler access
https://acme.example: robots.txt applied, llms.txt no.
- search: allowed OAI-SearchBot; blocked none
- user: allowed none; blocked none
- training: allowed none; blocked GPTBot
