# Operations go to a player's id

A Minecraft name can change hands, an id cannot. An operation that carries only a name reaches whoever
has the name when it runs. So every operation Valhalla-Updater sends for a player carries the id.

## From what staff type to an id

`modules/playerTarget.js` finds the player, `discord/commands/util/pickPlayer.js` asks. All commands with
a `player` option for an operation use them. The option takes a name or an id.

|Typed|What happens|
|--|--|
|a name one player has and nobody had before|goes on without a click, the reply shows name and id|
|a name with more than one holder, now or earlier|all of them with name, id and last seen, staff pick one|
|a name that was given up and nobody has now|the earlier holder is shown and has to be picked|
|an id of a known player|goes on without a click|
|anything else, or a failed lookup|says so, nothing is sent|

`bifrost.players` has one doc per id with the name of the last login. A change overwrites the name, no old
one is kept. Two docs share a name only while the first holder has not been back. Earlier holders come from:

- `valhallamc.players`, the old database, frozen 2026-04-01. 2026-12-24: 310 accounts have another name now,
  and 26 of the old names belong to another account.
- the first and the last chat row under the name in `bifrost.logs`. Rows carry an id since 2026-11-28. The
  search needs the exact capitals (the index has them), and a read over 3 s is skipped with a line in the log.

Not found: a name given up between those two dates, and one whose holder never wrote in chat since. For that
the reply shows name and id. The id always works.

## What each operation sends

"Old jars" are the jars that are live on 2026-12-24: bifrost-lib 6354bc2 on most servers, and 3895bfe, b25d3c5,
9905217, 2271f0b, 246566e, af89bd1, 39b1055, fdbd3d2 and 5189b89c, which have the same code in the files below
(git diff). "New jars" are the branches ops-by-id and ops-by-id-1710: with an id only the id counts.

|Operation (sent by)|1.7.10 and 1.12.2, old|Modern and 26.1.2, old|Sent|Can an old jar hit another player?|
|--|--|--|--|--|
|give_item (/give-item, cake bank, quest event rewards)|first player online with the id OR the name|id, then name|id|no, there is no name to match|
|remove_item, dry run and apply (/remove-item)|the same|id, then name. Offline edit: id|id|no|
|teleport to spawn (/rescue)|the same|id, then name. Offline edit: id|id|no|
|inspect_inventory (/inventory, /rescue, the online check below)|the same|id, then name. Offline edit: id|id|no|
|quest_complete, quest_reset (/quest)|name only, fails without one|name only, fails without one|id and the name the server has for the id|only by name, so see below|
|account_reset (/account-reset)|its children get the same target: quest_reset by name only, team and claims by id then name, the rest as above|the same, team and claims by id|id and the name the server has for the id|only by name, so see below|

Checked by reading `ServerPlayerOps`, `ServerInvSnapshots`, `OfflinePlayerOps`, `TeamOps` and `QuestOps` of the
four trees at 6354bc2. `test/staffOps.test.js` runs every command against these lookups with
the earlier holder and the new holder of a name online. No server ran.

Yggdrasil (main, c205ebb) takes an id alone everywhere: a waiting operation wakes on the id (or the name, when it
has one), and the dry-run check compares the ids.

### /account-reset: always a button

It cannot be undone, so nothing goes out before a button that stands beside the name, the id, last seen and what
is reset. That is so for one clear hit who is online too, and after the pick between two holders. The server is
asked after the button, so the name is fresh. The other commands got no extra click.

### Quest operations and the account reset: the name counts

Right before one of them goes out, VU asks the server for the inventory of the id. The answer of an online
player has the id and the name the server knows them by, and that name is sent. No such answer means offline,
or no link, or a server that said nothing for 8 s. The last two read "No answer from the server". Then it
depends on the name of the last login, the one that would be sent:

|The name|What happens|
|--|--|
|nobody else has or had it|one more click. The text says that it runs at the next login and finds the player by the name. It waits up to 7 days|
|somebody else has or had it, or the lookup failed|refused, nothing is sent|

For /account-reset the text names the quests and the inventory. With Yggdrasil main (c205ebb) both can hit the
other account, from 82ec1aa on only the quests.

What is left: the player changed the name since the last login, another account took it, and that one joins
within the 7 days, on an old jar. The text shows when the player was last seen. Mojang keeps a name for its last
owner for about five weeks (not tested here), so for a player seen in the last month nobody else can have it yet.
With new jars on every server the id decides here too, and the click can go.

## /give-item and /rescue for somebody offline

The operation waits for the id up to 7 days. The reply says that it is queued and runs at the next login, with
the id of the operation, and not to send it again: a second /give-item gives twice. The same when the server
does not answer in time, because the operation exists by then.

## /restore-inventory

No such command here, it has a branch of its own (restore-inventory-command). Nothing in this repo sends
`restore_inventory`. The API of Yggdrasil takes it from whoever calls it, so the check that a snapshot goes to
its own player is there: branch waiting-ops-by-id, 82ec1aa. Main (c205ebb) checks only the name when the caller
sends no id.
