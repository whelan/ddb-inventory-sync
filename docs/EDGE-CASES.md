# Edge cases

What the module does in each situation, and the test that holds it there
(`core` = `tests/core.test.js`, `glue` = `tests/glue.test.js`, `proxy` = `whelan/ddb-proxy`
`test/inventory.e2e.test.js`, `scenarios` = `tests/scenarios.test.js`, the Item Piles runner).

## Who sends, and what is ignored

| Situation | Behaviour | Test |
|---|---|---|
| Several GMs, or a player makes the change | Only the active GM client sends; it sees every client's change | glue *ignored: …another GM client* |
| The same GM user in two tabs or on two devices | One sends: a lease on the GM user's flags, renewed every 30 s, taken over when released or 75 s stale. A tab keeps its session through a reload (sessionStorage). The other tabs keep their snapshots | core *SenderLease*, glue *two tabs of the same GM* |
| Page reload (or crash) with ops waiting or failed | The sending tab keeps the queue in localStorage: waiting ops run again, an op that was in progress goes to the failed list, removals keep their row ids; a taking-over tab adopts it. Hot reload: only the failed list moves | core *SyncQueue: snapshot…*, glue *the queue survives a page reload* |
| No GM online | Nothing is sent and nothing is queued — changes while no GM is connected are not synced | (by design) |
| Merchant, loot pile, any actor that is not mapped | Ignored | glue *ignored: merchant…* |
| Unlinked token of a PC (shares the actor id) | Ignored | glue *ignored: …unlinked token copy* |
| Spells, features, anything not inventory | Ignored | core *planCreate* |
| Two actors mapped to the same D&D Beyond character | Diagnostics warns (changes would go out twice) | diagnostics |
| DDB Importer's dynamic sync also on | Warning at load and in diagnostics | diagnostics |
| `{ 'ddb-inventory-sync': { skip: true } }` in options | Not sent | glue *ignored: …skip option* |
| `api.pause()` (e.g. during re-imports) | Not sent; snapshots keep updating so later deltas stay right | glue *ignored: …pause* |

## Imports (DDB Importer rebuilding a sheet)

| Situation | Behaviour | Test |
|---|---|---|
| Burst of new items that carry D&D Beyond ids | Not sent (import guard) | glue *DDB Importer rebuild* |
| Burst of deleted imported items | Not sent — would otherwise delete rows on D&D Beyond | glue *DDB Importer rebuild* |
| Item update that also changes description, name, … | Not sent (D&D Beyond already has it); snapshot updated | glue *an import updating many fields* |
| Actor update with coins **and** other data | Not sent | glue *an import updating many fields* |
| Loot pile take of many plain items | Sent — only bursts of mostly imported items trip the guard | glue *a loot pile take* |
| Loot of items DDB Importer put in a compendium (`ddbimporter.id` 0) | Sent — only a real character row id (> 0) counts as an import | core *looksLikeImport* |
| A player hands 9+ DDB-imported items to another player | Sent: new items count as imported only if their ids are this character's own rows (one read); removed items only if their ids are not now on another actor. D&D Beyond unreadable → stays an import | glue *a player hands 10…*, *a DDB Importer re-import…* |

## Items

| Situation | Behaviour | Test |
|---|---|---|
| Name matches an official and a legacy printing | Current printing wins; homebrew beats both | core *buildIndex* |
| No D&D Beyond item with that name | Custom item (name, description, cost, weight), or skip by setting | core *planCreate*, glue *party loot* |
| Item list cannot be loaded (proxy down, bad cobalt) | The add **fails** (kept for retry); never silently turned into custom items | glue *items list unavailable* |
| Stack changed before its add went out | One add with the final stack | glue *stack changed before…* |
| Created and deleted before its add went out | Nothing sent; an existing stack with the same name is untouched | glue *created and removed at once* |
| Copy from a trade carries the source's row id | Gets its own row; source row removed | glue *trade between two synced PCs* |
| Item without a stored row id changes | Linked by definition, then name, to an unclaimed row (prefers same quantity) | core *engine quantity on an unlinked item*, *findRowFor* |
| Item known not to be on D&D Beyond is removed | No-op — never links by name to someone else's stack | core *engine remove …known-missing* |
| Item not on D&D Beyond grows | Added with its stack | core *engine quantity on an item not on D&D Beyond* |
| Add answers without row ids | Row found by reading (newest unclaimed match) | core *engine add: no row id*, glue *answers an add without row ids* |
| Row deleted on D&D Beyond, then removed in Foundry | Nothing to do, no error | core *engine remove …already gone* |
| Row deleted on D&D Beyond, then Foundry +1 | Delta mode: only the +1 goes back (not the whole Foundry stack); a Foundry decrease sends nothing | glue *a row the player deleted…* |
| Add retried (`retryFailed`) after the item got its row another way, or after a verify failure | Not added again | glue *retryFailed after the item was added…* |
| Used up to 0, then bought again while the queue is busy | The change never jumps over the waiting removal | core *SyncQueue: a change never jumps…* |
| Item arrives equipped / attuned (or is equipped before its add goes out) | Equipped / attuned on its new row (characters, *Sync equipped* on) | glue *an item that arrives equipped…* |
| Copy carrying another item's row ids (transfer, Foundry duplicate) | Ids cleared on the item when its add is queued (also in dry run), so a reload cannot bring them back | glue *a copy that carries…* |
| Quantity set to 0 | Removal | core *planUpdate* |
| Equip / attune | Sent for characters, skipped when D&D Beyond already agrees, not for the party | core *engine equipped*, glue *equip and attune* |
| Item inside a Foundry container | Added to the character's root on D&D Beyond (container moves are not synced) | (known limit) |
| Party inventory | Read with the proxy's `partyRead` (the sheet's `party/inventory/{campaignId}`), so it is linked, verified and in delta mode like a character | core *engine add to the party*, glue *readParty* |
| Older ddb-proxy without `partyRead` | Probed once: the party is written without reading (coins absolute), one warning; diagnostics shows "Party inventory read" | core *older proxy without partyRead*, glue *diagnose* |
| Gold moved into the party on D&D Beyond | Kept (delta). *Party purse from D&D Beyond* (off / at world load / always) or `api.pullPartyCoins()` brings it into the Foundry party actor, not sent back | glue *party purse from D&D Beyond* |
| Party custom item after the carrier changed | Deleted through the carrier it was created with (flag `ddbCustomCarrier`), then the current one | core *a party custom item is deleted through…* |
| Name in a different form on D&D Beyond | Combined variants: +N off/on, " Armor", "Flask of" / " Bottle" / " Set", both word rotations, "X of Y Z", plural; D&D Beyond names without "(...)" last. Plus "X Armor of Y", lengths ("String, 10 ft.") and a small alias table (Pitcher, Tankard, Scroll Case, Elemental Gems, Chess Set, books). Live run: 880/885 of `dnd5e.items` and 567/635 of `dnd5e.equipment24` matched; the rest are not on D&D Beyond (traps, Deck of Many Things cards, Trinket, Unarmed Strike) | core *matchDefinition…* |
| Non-stackable stack (3 Daggers) | One D&D Beyond row per copy; the item keeps all row ids (flag `stack`), quantity changes add or remove rows, removal removes all; adds go in batches of 10. A row D&D Beyond stacks anyway (Piton ×4) is a plain stack | core *non-stackable…*, glue *buying 3 daggers* |
| Add of a stackable item | D&D Beyond's add counts bundles and keeps at most 10 (Torch 13 → 10, Bolts 40 → 200); the quantity is set right after | core *capped a stackable add* |
| Bundle item (Ball Bearings, Bolts) | D&D Beyond counts units; a Foundry item priced per bundle counts bags and is multiplied, one priced per piece is not; ammunition and a stack of a bundle or more (now, or in the compendium item it came from) always count pieces | core *unitFactor*, *bundle counted in bags* |
| Item matched by a flag | Still gets stacking info from the catalog (keyed `entityTypeId:id`, ids repeat across types) | core *matchDefinition by flag…* |
| Unidentified item (dnd5e) | Custom item under the unidentified name and description, no price, never the DDB Importer definition; identify (or hide again) replaces it | core *planCreate: an unidentified item*, glue *an unidentified magic item* |
| Existing items linked before this version | `api.link` gives them their rows and bundle factor and clears a wrong one | glue *link: a non-stackable stack…* |

## Quantities and coins (delta vs absolute)

Players also use the D&D Beyond sheet. In **delta** mode (default) the module reads the character
and applies the Foundry change to what D&D Beyond holds.

| Situation | Delta mode | Absolute mode | Test |
|---|---|---|---|
| Player used 1 of 2 potions on D&D Beyond, Foundry buys 1 (2→3) | D&D Beyond 2 | D&D Beyond 3 | glue *a player used a potion* |
| Player spent gold on D&D Beyond, Foundry spends 3 gp | Both spends count | Foundry's purse wins | glue *coins: delta…* |
| Delta would go below 0 | Clamped at 0 (row removed for items) | — | core *engine currency*, *delta to 0* |
| A payment in a coin D&D Beyond has none of (2 cp out of a purse of gold, purses drifted apart) | Change is made: a gp breaks into 9 sp 10 cp, an ep into 5 sp; never change in ep. Only when the whole purse cannot cover it does it end empty, with a warning saying how much was short | — | core *applyCoinDelta*, glue *paying copper that only Foundry holds* |
| Foundry stack of 2 removed, D&D Beyond has 5 | 3 stay on D&D Beyond | Row removed | core *engine remove: only the stack that left* |
| Previous value unknown (actor mapped mid-session) | Falls back to absolute for that change | — | core *planUpdate …unknown previous* |
| Party coins | Delta on what the party holds on D&D Beyond (read with `partyRead`): gold a player moved there is kept | Absolute | core *engine currency … the party too* |
| Several quick changes | Folded into one write, deltas summed | Latest value | core *coalesce and merge*, glue *several quick coin changes* |
| Coins sent | Always all five coins, never a partial purse | | core *planCurrency* |
| Table without electrum (*Electrum pieces* off) | ep goes as 5 sp each, also ep already on D&D Beyond at the next coin change | same | core *planCurrency without electrum*, glue *no electrum at the table* |

## Failures

| Situation | Behaviour | Test |
|---|---|---|
| Network error, timeout, 429, 5xx | Retried twice (1 s, 3 s) | core *engine retries*, glue *busy (503)* |
| 4xx (rejected) | Not retried; error notification; kept in `api.failed`; `api.retryFailed()` | glue *rejected write* |
| Write accepted but not applied | *Verify writes* reads it back and reports | core *engine verify* |
| Bearer token expired | Proxy refreshes it once | proxy *expired bearer token* |
| Auth service down | Proxy answers 401 instead of hanging | proxy *auth service being down* |
| Wrong cobalt | 401, error notification | proxy *a wrong cobalt* |
| Character private / not yours | 502 with `ddbStatus` 403 | proxy *errors come back as 502* |
| Payload with extra fields or another characterId | Stripped by the proxy whitelist | proxy *only whitelisted fields* |
| Proxy unreachable | Client error after 15 s at most; retried | core *ProxyClient … times out* |

## Self-test safety

| Situation | Behaviour | Test |
|---|---|---|
| Coin call adds instead of setting | Detected, opposite call restores the purse, reported ❌ | glue *self-test catches a currency call that adds* |
| Anything it created | Removed again; a failed cleanup is reported with the row id | glue *self-test passes … leaves nothing behind* |
| Test character not in the party's campaign | Party step skipped with a warning | selftest |

## Item Piles, played for real

`tests/scenarios.test.js` runs the scenario runner (the world macro) against a fake Item Piles
with Item Piles' behaviour: stacks merge by name, purchases cost the price, selling pays half,
and transfers copy item flags. A run covers merchant buy, buy again, sell back, loot pile
take-all with a custom item, use, a player editing on D&D Beyond, give to another PC, and the
party stash. The checks run after every step, then cleanup returns D&D Beyond to where it was.
The same file shows that a wrong coin call fails a step, that dry run, leftovers and a non-mock
proxy are refused, and that the runner also works without Item Piles.
