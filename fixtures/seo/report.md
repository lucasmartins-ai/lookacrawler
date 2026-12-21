# SEO audit: localhost
Start http://127.0.0.1:PORT/ → http://localhost:PORT/ (301). 13 pages fetched (12 by links, 1 from sitemaps only), 0 canonical or hreflang targets checked. Budget 100 pages, depth 5: not reached. robots.txt: applied. Sitemap files read: 1 of 3. 1.5 s.

## Summary
| Check | Failing | Detail |
|---|---|---|
| Status codes | 1 | 1 page of 13 did not return 200 (1 more redirected to another host, not followed) |
| Redirects | 2 | 2 URLs redirect (1 with 2 or more hops, 0 hit the redirect limit); 2 internal links point at a redirect |
| Titles | 2 | 0 missing, 0 outside 20-65 characters, 1 duplicate group (9 indexable pages) |
| Meta descriptions | 7 | 1 missing, 1 outside 70-165 characters, 1 duplicate group (9 indexable pages) |
| H1 | 0 | 0 without an H1, 0 with more than one |
| Canonicals | 0 | 0 missing, 0 conflicting, 1 points elsewhere (0 to a bad target or another host) |
| Indexability | 2 | 1 noindex page (1 listed in a sitemap); 1 URL Googlebot may not fetch |
| hreflang | 2 | 2 pages of 2 with hreflang have issues; codes: en-gb, en-uk, pt-br, x-default |
| Internal links | 2 | 1 broken target; 1 page links to a host variant; 5 indexable pages have one inbound link or none |
| Orphan pages | 1 | 1 sitemap URL with no inbound link |
| Sitemap coverage | 4 | 8 URLs in 1 sitemap; 2 indexable crawled pages missing from them; 2 listed URLs with a problem (redirect, error, noindex, other canonical) |
| Structured data | 1 | 1 schema.org type; 9 of 11 pages without JSON-LD; 1 with JSON-LD that does not parse |

## Status codes
1 page of 13 did not return 200 (1 more redirected to another host, not followed).
| Status | Pages |
|---|---|
| 200 | 11 |
| other host, not followed | 1 |
| 404 | 1 |

### Pages that did not return 200
| URL | Status | Linked from |
|---|---|---|
| /broken | 404 | / |

## Redirects
2 URLs redirect (1 with 2 or more hops, 0 hit the redirect limit); 2 internal links point at a redirect.
| From | Hops | To | Final status | Internal links to it |
|---|---|---|---|---|
| /old | 301 → 301 | /new | 200 | 1 |
| /chat | 301 | 127.0.0.1/elsewhere | other host, not followed | 1 |

## Titles
0 missing, 0 outside 20-65 characters, 1 duplicate group (9 indexable pages).

### Duplicates
| Title | Pages | Example | Example |
|---|---|---|---|
| Duplicate widget title for two pages | 2 | /dup-a | /dup-b |

## Meta descriptions
1 missing, 1 outside 70-165 characters, 1 duplicate group (9 indexable pages).

### Missing or off-length
| URL | Issue | Description |
|---|---|---|
| /dup-b | missing |  |
| /orphan | length 371 (aim for 70-165) | Widgets for every workshop, made in small batches and shipped within two days of your order. Widget… |

### Duplicates
| Description | Pages | Example | Example |
|---|---|---|---|
| Widgets for every workshop, made in small batches and shipped within two days of your order. | 5 | / | /en/ |

## H1
0 without an H1, 0 with more than one.

## Canonicals
0 missing, 0 conflicting, 1 points elsewhere (0 to a bad target or another host).
| URL | Issue | Canonical | Target |
|---|---|---|---|
| /products | points elsewhere | /about | ok |

## Indexability
1 noindex page (1 listed in a sitemap); 1 URL Googlebot may not fetch.

### noindex pages
| URL | In a sitemap |
|---|---|
| /noindexed | yes |

### Disallowed for Googlebot by robots.txt
| URL |
|---|
| /no-google |

## hreflang
2 pages of 2 with hreflang have issues; codes: en-gb, en-uk, pt-br, x-default.
x-default on 1 of 2 pages with hreflang.

### Languages
| Code | Pages |
|---|---|
| en-gb | 1 |
| en-uk | 1 |
| pt-br | 1 |
| x-default | 1 |

### Issues
| URL | Issue | Code | Target |
|---|---|---|---|
| /pt/ | no return link | en-GB | /en/ |
| /pt/ | no return link | x-default | / |
| /en/ | UK is not a region code (use GB) | en-UK | /en/ |

## Internal links
1 broken target; 1 page links to a host variant; 5 indexable pages have one inbound link or none.
1 linked URL not checked (robots.txt, --include/--exclude or the page budget).

### Fewest inbound links
| URL | Inbound links |
|---|---|
| /orphan | 0 |
| /dup-a | 1 |
| /dup-b | 1 |
| /no-google | 1 |
| /new | 1 |

### Broken links
| Target | Status | Linked from | Links |
|---|---|---|---|
| /broken | 404 | / | 1 |

### Links to host variants
| Target | Pages | Linked from |
|---|---|---|
| /about | 1 | / |

## Orphan pages
1 sitemap URL with no inbound link.
| URL | Status |
|---|---|
| /orphan | 200 |

## Sitemap coverage
8 URLs in 1 sitemap; 2 indexable crawled pages missing from them; 2 listed URLs with a problem (redirect, error, noindex, other canonical).

### Sitemaps
| Sitemap | State | URLs |
|---|---|---|
| /sitemap_index.xml | index | 2 |
| /sitemap-pages.xml | read | 8 |
| /sitemap-gone.xml | failed: HTTP 404: Not Found | 0 |

### Indexable pages missing from every sitemap
| URL |
|---|
| /dup-a |
| /dup-b |

### Sitemap URLs with problems
| URL | Issue | Target |
|---|---|---|
| /noindexed | noindex |  |
| /old | redirects | /new |

## Structured data
1 schema.org type; 9 of 11 pages without JSON-LD; 1 with JSON-LD that does not parse.

### Types
| Type | Pages |
|---|---|
| Organization | 2 |

### JSON-LD that does not parse
| URL | Broken blocks |
|---|---|
| /about | 1 |

### Pages without JSON-LD
| URL |
|---|
| /products |
| /pt/ |
| /en/ |
| /dup-a |
| /dup-b |
| /no-google |
| /noindexed |
| /new |
| /orphan |
