# Rattle programs on a shared base

What Charter's services need when they are written in [Rattle](https://github.com/anthropics/rattle), a language like Rust
whose compiler checks proofs. `base/` is that code, and each program beside it is built with a copy of it. `docs/ops.md`
says how a server gets the host. `core/` is a program of its own, and shares one rule with this: `host/` is built with a copy of its rule of paid time.

| Path | What it is |
|---|---|
| `base/src/` | The shared modules. `json.rt` reads and writes JSON, `http/` reads and writes the heads and bodies of HTTP/1.1, and has a server and a client, `sha256.rt` makes a digest, `hmac.rt` one under a key, `door_message.rt` makes the text that the door signs, `signer.rt` finds who signed a message, with `keccak.rt` and `secp256k1.rt`, `base64.rt` is base64, `lines.rt` splits a file of lines, `store.rt` keeps files, and `framed.rt` reads the questions of tests |
| `base/specs/` | What the contracts mean. **To know what is promised, read these**, `Json.antt` for JSON, `Http.antt` for HTTP and `Lines.antt` for a file of lines. `Reading.antt`, and the last part of `Http.antt` and of `Lines.antt`, are what private functions promise one another, but for `Fits` in `Http.antt`, which is in the contracts of `Chunks::new` and `Chunks::add` |
| `base/proofs/` | Why it holds. Rattle checks these, so you need not. `Examples.antt` has worked examples |
| `check/` | `base-check`, which answers questions about `base/` for the tests (`src/rattle-base/check.ts`) |
| `serve/` | `base-serve`, a small service on 127.0.0.1 and a caller, to test the server and the client of `base/` (`src/rattle-base/server.test.ts`, `client.test.ts`) |
| `host/` | `charter-host`, the host in Rattle, which can take the place of `src/host/main.ts`. Its tests are in `src/rattle-host/` |
| `door/` | `charter-door`, so far the website, which can take the place of the door in TypeScript for its pages. Its tests are in `src/rattle-door/` |
| `bin/` | The programs, and what they were built from: `built.json` has the fields of `core/bin/built.json`, but `program` has a hash for each program, by its name, and `paid` is that of the two files copied from `core/` |
| `build.sh` | Proves each program, checks that broken versions are refused, and writes `bin/` |

## JSON

**What Rattle checked** (the contracts of `read`, `write` and `get` in `base/src/json.rt`):

- If a text is exactly what is written of a well-formed value, `read` gives that value back.
- `write` adds exactly what is written of the value, and changes nothing before it. So reading what was written of a
  well-formed value gives the value again.
- Whatever bytes `read` is given, a value that it accepts is well formed: at most 64 arrays and objects one inside another,
  each `Int` from -(2^53 - 1) to 2^53 - 1, each `Raw` a JSON number that `Int` does not cover, each string and key UTF-8.
- What is written of such a value has no byte under 32 in it, so it is one line. The byte 127 is written as it is.
- `gives_the_last`: what `get` gives of an object is the value of a member with the key, and no later member has that key. It
  gives None only when no member has it, and for anything but an object.
- The code does not panic.

**What is only tested** (`src/rattle-base/json.test.ts`, against `JSON.parse` and `JSON.stringify` on the same bytes):

- That what is written is what `JSON.stringify` writes. `specs/Json.antt` says what is written, and that it says the same as
  JavaScript is not proved.
- How a text is read that `write` would not write: with space, or with other escapes, such as `\/` and `\u00e9`.
- That what is not JSON is refused, and by which name.
- That the member `get` gives is the one that `JSON.parse` keeps, on 100,000 random objects.
- Everything `base-check` itself does with its input and output. It has no contract.

**The contracts do not say that a call ends.** Each holds of a call that returns. `read` goes at most 64 deep, but `write`
goes as deep as the value it is given. Nor do they say how much memory a call takes: `read` has no limit on the length of
its text, so its caller has to have one.

### Where it differs from JavaScript

Refused by `read`, though `JSON.parse` takes it:

| Text | Refused as |
|---|---|
| Half of a surrogate pair alone in a `\u` escape: `"\ud800"` | `Utf8` |
| A string with bytes that are not UTF-8, which JavaScript replaces with U+FFFD before `JSON.parse` sees them | `Utf8` |
| More than 64 arrays and objects one inside another | `Depth` |

Accepted, and written in another way than `JSON.stringify(JSON.parse(text))`:

| Text | Here | JavaScript |
|---|---|---|
| A number that is not a whole one from -(2^53 - 1) to 2^53 - 1, or is written in another way: `1.50`, `1e3`, `-0`, `9007199254740993` | Keeps its text | `1.5`, `1000`, `0`, `9007199254740992`, and `null` for `1e400` |
| A key that comes twice: `{"a":1,"b":2,"a":3}` | Every member is kept, in order | The last value, in the first place: `{"a":3,"b":2}` |
| A key that is a whole number under 2^32 - 1: `{"b":1,"2":2}` | Keeps its place | Goes first: `{"2":2,"b":1}` |

A test pins each of these. No other difference from `JSON.parse` is known. The host's `rawJson` takes more than `JSON.parse` does:
see "Requests from the door", below.

### What is left to the caller

- **To look a key up with `get`, or to refuse an object that has a key twice.** An `Obj` is a list with every member, in order, and
  JavaScript has the last of those with the same key, as `get` does. `member` in `serve/src/main.rt` gives the first, and may,
  since its callers refuse any object with a member too many. It is not one to copy.
- To give `read` a text of a length that it has the memory for.

## SHA-256 and the door's message

`sha256` gives the digest of some bytes. `door_message` gives the text that the door signs for each request to a host, as
`doorAuthMessage` in `src/door-auth.ts` does. It checks no signature.

**What Rattle checked:** the code does not panic. Nothing else.

**What is only tested** (`src/rattle-base/message.test.ts`):

- That a digest is right, against the published examples and against `node:crypto` on 20,000 random inputs, of every length
  from 0 to 300 bytes among them. No contract says it.
- That the message is the one of `doorAuthMessage`, on 5,000 random requests. No contract says this either.

### Where the message differs from JavaScript

`door_message` leaves four things to its caller, and may give another text than `doorAuthMessage` when they are not seen to:

- **The origin** has to be in the form that `new URL(x).origin` gives. `doorAuthMessage` puts it in that form itself.
- **The method** has to be ASCII. `door_message` puts only the letters a to z in upper case, where `toUpperCase` also changes
  others: `é` to `É`, `ß` to `SS`, `ı` to `I`. For ASCII the two do the same.
- **The body** has to be UTF-8, so a service has to refuse one that is not. `door_message` hashes the bytes as they are. The host in
  TypeScript decodes the body first (`rawJson` in `src/door-auth.ts`), so it hashes U+FFFD in place of bad bytes. And it unpacks one
  that is compressed before it hashes it ("Requests from the door", below).
- **The time** has to be at most 2^53 - 1. `door_message` writes any `u64` exactly, and a JavaScript number may not hold it.

`base-check` refuses these, though `doorAuthMessage` takes them:

| In `[origin, method, path, body, ts]` | Refused as |
|---|---|
| A method that is not ASCII, also one that `toUpperCase` leaves as it is | `method` |
| A `ts` that is negative, over 2^53 - 1, or not written as a whole number: `-1`, `1.5`, `1e3`, `-0` | `ts` |
| Half of a surrogate pair in a string, which JavaScript hashes as U+FFFD | `Utf8` |

A test pins each of these, that the origin is taken as it is given, and that a body which is not UTF-8 is hashed as it is.
`m` can't bring `door_message` such a body or a larger `ts`, so the body is pinned through `s`, and the time by its refusal.
No other difference is known.

## HMAC-SHA256

`hmac_sha256(key, message)` gives the digest of RFC 2104, with a key of any length. It copies the message, so its caller has to have a limit on its length.

**What Rattle checked:** the code does not panic. Nothing else.

**What is only tested** (`src/rattle-base/message.test.ts`): that it is right, against the seven cases of RFC 4231 and against `node:crypto` on 5,000 random keys and messages of 0 to 200 bytes, with a key
of each length among them.

## Who signed

`signer.rt` finds the address whose key signed: `of_message` for a message that was signed as `personal_sign` does it (EIP-191), and
`of_digest` for a digest, such as that of typed data. `parse_address` reads an address. `keccak.rt` is the hash that both need,
and `secp256k1.rt` finds the key. All of it works on public data, and **the time it takes depends on that data, so none of it is
to be used with a private key**.

**What Rattle checked:** the code does not panic. Nothing else. That the right signer is found rests on the tests alone.

**What is only tested** (`src/rattle-base/signer.test.ts`):

- That a digest is right, against five published ones and against viem's `keccak256` on 20,000 random inputs, of every length from 0
  to 300 bytes among them.
- That the signer is the one that viem's `recoverMessageAddress` gives, or that both refuse, on 100,000 signatures, of which a third
  are damaged: a bit flipped, `r` or `s` as 0, n - 1, n or n + 1, another `v`, another length.
- The same for `of_digest` against `recoverAddress`, where the sums on the curve are of a point and itself, or of a point and its
  opposite, where no key is left, and where a digest is n or more.
- The 252 cases of `ecdsa_secp256k1_sha256_p1363_test.json` of Wycheproof (`src/rattle-base/vectors/`). They have no `v`, so both are
  tried: a comment in the test says how.
- That `parse_address` takes what viem's `isAddress` takes: `0x` and 40 hex digits, in lower case or with the right checksum.

A signer is found in about a third of a millisecond on the Rattle server.

### Where it differs from viem

viem, whose `recoverAddress` the x402 library calls too, takes more than one text for the same signature. `signer` takes the one that
viem writes itself, and which the door sends. The others are refused, as None:

| A signature | viem |
|---|---|
| With `s` in the upper half, over (n - 1) / 2. Anyone can make it from the one with `s` in the lower half, with no key | Gives the same signer |
| With `v` as 0 or 1, also with one digit, so 129 digits in all | Takes them for 27 and 28 |
| With a capital in its hex | Takes it |
| Text that is not hex, of 65 bytes | Takes its bytes for `r`, `s` and `v` |

A test pins each of these. No other difference is known. Both refuse a `v` of 29 or 30, which is how an `x` of n or more would be
said. About one signature in 2^127.65 has one.

### What is left to the caller

- **To compare the address with the one that it expects.** An answer is no yes: about half of all `r` and `s` give some
  address, whoever made them up.
- To make the digest of typed data, with the domain in it, and to see that a message is not one from before.
- To limit the length of what is hashed. `of_message` and `keccak256` have no limit of their own, and `of_message` copies the
  message.

## Base64

`base64.rt` writes and reads the standard alphabet with its padding.

**What Rattle checked:** the code does not panic. Nothing else.

**What is only tested** (`src/rattle-base/signer.test.ts`): that `encode` writes what `Buffer` does, and that `decode` gives those bytes
back, on 5,000 inputs of 0 to 300 bytes; and that `decode` refuses any text that `encode` does not write, on 50,000 damaged ones.

Refused by `decode`, though `Buffer` reads it: text with no padding, with space, with `-` and `_`, with more after its padding, or
with bits in its last digit that belong to no byte, such as `QR==`. A test pins each. `decode` has no limit on the length of its text,
so its caller has to have one.

## HTTP heads and bodies

`http/head.rt` reads the head of a request or a response, and writes one. `http/body.rt` says how long a body is, and joins
one that comes in chunks. These two open no socket: they are given bytes. Two readers of one connection who disagree where a
message ends can be made to take a part of one for another, so what others read in more than one way is refused.

**What Rattle checked** (the contracts, with `base/specs/Http.antt`):

- `no_injection`: when `write_response` or `write_request` gives a head, its bytes are exactly these lines, each with CR LF
  after it: the first, one for each header given, in order, `name: value`, then `Content-Length`, and the blank one. And a
  reader that also ends a line at a carriage return or a line feed alone finds the same lines, and no more.
- `one_length`: of the lines after its first, exactly one has the name `Content-Length` or `Transfer-Encoding`, in any case
  and with any spaces or tabs in it or around it, and it is the `Content-Length` of the body's length that was given.
- `length_is_one`: `length_of` gives a number only when there is one `Content-Length`, which is digits alone that write that
  number, no `Transfer-Encoding`, and the number is within the limit. It gives `Chunked` only when there is one
  `Transfer-Encoding`, which is `chunked` in any case and nothing else, and no `Content-Length`. It gives `None` only when
  there is neither. Anything else is refused.
- `within`: a body that `unchunk` gives is within the limit, and took no more bytes than there were. The same holds each time
  that bytes are added to a body as it comes (`Chunks::add`): what was taken so far, with what is still to come of a chunk
  that was let in, is within the limit, and what is left for extensions and trailers never grows past 8,192 bytes.
- `short`: while the body has not ended, at most 8,201 of the bytes that were given are left untaken, for the caller to bring
  again. Of what follows a body that has ended it says nothing.
- The code does not panic.

**What is only tested** (`src/rattle-base/http-parse.test.ts`): that the head of a request is read rightly, against the
server of `node:http` on loopback with 50,000 random heads and 10,000 damaged ones; that of a response, against its client with
10,000 damaged heads; that chunks are joined rightly, against the server with 10,000 random bodies and 10,000 damaged ones;
that a message ends at the same byte as for Node; what is refused, and by which name. These were not compared with Caddy.
**The contracts do not say that a call ends,** nor that what is well formed is taken.

**Limits.** A head has at most 16,384 bytes, with its blank line, and 1,000 headers. A `Content-Length` has at most 19 digits,
and the size of a chunk 8. All the extensions and trailers of one body have at most 8,192 bytes together, where each trailer
counts with its CR LF. A chunk over the limit is refused when its size is read, before its bytes come.

### Where it differs from node:http

Refused here, though `node:http` takes it:

| In the head of a request, and all but the second and third row in that of a response | Refused as |
|---|---|
| A byte over 0x7e in a value, which Node reads as latin1 | `Syntax` |
| A target that does not start with `/`, such as `http://a.example/` or `*`, or that has a `#` | `Syntax` |
| Two spaces in the first line, or a first line with no version | `Syntax` |
| A blank line before the first | `Syntax` |
| `HTTP/2.0` or `HTTP/0.9` | `Version` |
| A `Transfer-Encoding` that is not `chunked` alone. Node gives the request to its handler, and may fail later | `Syntax` |
| A `Transfer-Encoding` in HTTP/1.0 | `Syntax` |
| A `Content-Length` of more than 19 digits, also when the first are zeros | `TooLong` |

| In the head of a response | Refused as |
|---|---|
| Two lines `Transfer-Encoding: chunked`, which Node's client takes as one. Its server refuses them in a request | `Conflict` |
| A status under 100 or over 599: `600`, `999`, `000`, and `099`, which Node reads as 99 | `Syntax` |
| A phrase after the status with a byte over 0x7e, or with a control character that is not a tab | `Syntax` |

| In a body in chunks | Refused as |
|---|---|
| A size of more than 8 digits, also when the first are zeros | `TooLong` |
| An extension with quotes, with nothing after its `=`, or with nothing between two `;` | `Syntax` |
| A byte over 0x7e in a trailer | `Syntax` |
| More than 8,192 bytes of extensions and trailers | `TooLong` |

Taken here, though `node:http` refuses it: a method that Node does not know, such as `BREW` or `get`, and `CONNECT` with a
path. A method is any token, and the service has to refuse those that it does not have.

A test pins each of these. The comparisons above, with Node 22, found no other. They changed one place in a valid message, so
they do not say that there is none.

### What is left to the caller

`http/server.rt` sees to all of these that concern a request, and leaves unknown methods to its handler. `http/client.rt` sees
to those that concern a response.

- To find the end of the head, the first CR LF CR LF, and to stop at 16,384 bytes without one.
- `Host`: none, or more than one, is not refused. Node answers 400 for none in HTTP/1.1.
- No body follows the head of a response to `HEAD`, or one with status 1xx, 204 or 304, whatever `length_of` says.
- A response whose length is not said ends with its connection. A request whose length is not said has no body.
- To read a body that comes in pieces with `Chunks`, which takes each byte once. `unchunk` starts at the first byte. After
  `add` has said that the body ended, or has refused it, it must not be called again.

`write_response` gives nothing for a status under 200 or over 599, or for a 204 or 304 with a body. It writes
`Content-Length: 0` for a 204, which RFC 9110 asks a server not to send.

### Requests from the door

The host in TypeScript reads these in another way than `base/` does, so a host in Rattle has to refuse them, or do as it does.
`src/rattle-base/door.test.ts` shows both sides of each. What `charter-host` does with them is under "Requests that it refuses", below.

| | `rawJson` and `requireDoor` | Here |
|---|---|---|
| `x-charter-door-sig` or `x-charter-door-ts` twice | Node joins the two with `, `, and the answer is 401, also when both are the same | `Request.headers` has each. **A caller has to refuse a request that names a header it relies on more than once** |
| `Content-Type` twice | The first counts. If that is not JSON the body is not read, and the hash is that of the empty text | `Request.headers` has each, in order |
| `Content-Encoding: gzip`, and the others that Express unpacks | The body is unpacked, and that is what is hashed and read | Hashed as it came. It is not JSON. **Refuse any `Content-Encoding`** |
| A byte order mark before the JSON | Passed over when it is read, and hashed with the rest | Hashed the same. `read` refuses it |
| `charset=utf-16le`, as an example of a `charset` that is not UTF-8 | Read in that form, and hashed as if it were UTF-8, with U+FFFD for what is not | Hashed as it came. `read` refuses it |
| A body of no bytes, sent as JSON | Read as `{}`, and hashed as the empty text | Hashed the same. `read` refuses it |

## The server

`serve` in `http/server.rt` answers HTTP/1.1 on a listener, with a thread for each connection, and gives each request and its
body to a handler. Before it reads a body it asks the handler with none, and an answer to that is sent at once and ends the connection. It stands behind Caddy: it has no TLS, and no defence against many clients but the limits below.

**What Rattle checked:** the server is memory safe and does not panic, for any handler that never panics, and a handler that may
panic is refused. The heads and bodies that it reads and writes go through the functions above, and their contracts hold here
too. That is all: **no contract says when it answers, what, or that a limit is kept.**

**What is only tested** (`src/rattle-base/server.test.ts`, with `base-serve`): its answers, against an Express app put together as
the host's is; the limits and the closes below; that a client that leaves, 512 that stall, and random bytes stop nobody else;
the same calls through Caddy 2.10.2, over HTTP/2 and HTTP/1.1, with a length and without.

**What was only tried by hand:** that a thread which Linux refuses closes that one connection; that an `accept` which fails is
tried again after 100 ms; and what becomes of a handler's headers, below. When memory runs out the process ends, and no
contract says that it can't.

| Limit | `Limits::usual()` | When it is met |
|---|---|---|
| `head_ms`: the whole head, from its first byte, or from the start of the connection | 10 s | Closed, with no answer |
| `body_ms`: the whole body, from the end of the head. The same again for the whole answer | 30 s | Closed, with no answer |
| `idle_ms`: from the end of an answer to the next first byte. Caddy waits 2 minutes, so this is more | 125 s | Closed |
| `body`: bytes in a body | 163,840 | 413 `{"error":"bad_request"}`, from the length alone if it is said, and closed |
| `connections` at once | 128 | 503 `{"error":"capacity"}`, and closed. 64 of these at once have a second to read it, and any more are closed at once |
| `requests` on one connection | 1,000 | The last is answered as any other, with `Connection: close`, and closed. What came behind it gets no answer, and was not looked at |
| A head of 16,384 bytes | | 400 `{"error":"bad_request"}`, and closed |

- A head or a length that is refused gets that 400, and so does a request that does not name one `Host`. HTTP/1.0 may name none.
- It closes after a refusal, after HTTP/1.0, after `Connection: close`, and after the last request of a connection. The last answer says `Connection: close`. Then it
  reads on for at most a second and 1 MiB, since a close with bytes unread can destroy the answer. A client that sends more
  after a 413 may not see it.
- Linux keeps at most 128 new connections waiting for the server to take them, which is what Rattle's library asks for. Node asks for
  511. When 512 clients came at the same moment and sent much at once, it was seen that Linux reset some of them, up to 102, before the server
  had them. A Node server with 128 had the same.
- `Expect: 100-continue` gets its 100 if the body is wanted and none of it came. Any other `Expect` is passed over, where Node
  answers 417.
- An answer to `HEAD` keeps its length and loses its body. Which paths answer `HEAD` is for the handler.
- A handler's `Connection` header is left out. Any other header or status that `write_response` refuses makes the answer
  500 `{"error":"internal"}`.
- It sends no `Date`. Caddy adds one.
- Chunks are taken as they come, and a wrong one is refused when its line or its data ends. Only a line that has not ended, of
  at most about 8 KiB, is looked at again when more comes.
- Nothing bounds the time of the handler. One that blocks holds its place among the connections, so to bound it is for the
  handler.
- Memory: 512 connections that each hold back the end of a body of 163,000 bytes took 261 MiB in all when it came in
  chunks of one byte, and 220 MiB in one chunk. Whoever sets a limit adds to this what the handler and its answers take.
- A connection keeps most of what its largest requests took until it ends, as each thread has a heap of its own. That is why it ends
  after `requests`. This is the most that `base-serve` took while each connection echoed 999 bodies of random length, up to `body`:

  | Bodies | 128 connections | 256 connections |
  |---|---|---|
  | One long string | 225 MiB | 444 MiB |
  | The same, in chunks | 358 MiB | 710 MiB |
  | `[1,1,..]`, the most values for its bytes | 450 MiB | 828 MiB |

  So `usual()` has 128. These are the heaviest bodies we tried, and a handler that keeps more than this one does needs more: whoever
  sets `connections` has to fit it to the memory there is. After the third kind 88 to 100 MiB stayed when all had left,
  with no steady growth over three rounds.
- Before there was a limit on `requests`, one hour under load failed its test: memory went from 118 MiB after 5 minutes to 146 MiB, and
  10% more was allowed. With it, and ten times as many large bodies, the median of each minute stayed between 97 and 100 MiB for 20 minutes, where it
  had gone from 111 to 152 MiB.
- The hour again, with the limit (`docs/rattle-stage-2-report.md`), passed: 87.8 million calls from 50 clients, one in ten hostile, and no wrong
  answer among those that could be checked. 62 MiB after 5 minutes and 60 at the end, never over 73, and 4 once the clients had left.

`base-serve <port> [head_ms body_ms idle_ms connections requests]` writes its port to its output, and Linux chooses one for 0.
`GET /v1/health` gives `{"ok":true}`, `POST /echo` the JSON it was sent, a body that is not JSON 400 `{"error":"bad_request"}`,
and anything else 404 `{"error":"not_found"}`. Unlike Express it takes a path only as it is written here, reads JSON whatever
its `Content-Type`, and takes a number, a string, `true`, `false` or `null` alone.

`base-serve keep <folder> <port> [..]` has two routes more, for the soak (`scripts/rattle-base-soak.ts`): `POST /saved` replaces
`<folder>/saved.json` with the JSON it was sent, and `POST /records` adds an object or an array to `<folder>/records.jsonl`. Each gives
`{"ok":true}` once that is synced, 400 for what it does not take, and 500 `{"error":"internal"}` if the file failed, after which the
record may be there all the same. One lock is around both, since `store.rt` has none.

`base-serve call`, `sign` and `descriptors` read JSON from their input, make calls with the client below, and write one JSON
object. `serve/src/main.rt` says what is in them.

## The client

`call` in `http/client.rt` sends one request on a connection of its own, to a loopback address (127.0.0.0/8 or `::1`) or a Unix socket, and gives the
answer.
`sign_with` sends one message to a signer on a Unix socket and gives its signature. Both have one limit of time, `ms`, for all of
it, the connecting too. Neither ever tries again. There is no TLS: a call that leaves the machine goes through a proxy on it, below.

**What an error says.** Code that moves money has to treat the first two and the others differently:

| Error | What happened | Can the other side have acted? |
|---|---|---|
| `Connect` | There was no connection. An address that is not loopback gives this too, and so does a name: nothing is looked up | No |
| `NotSent` | No byte of the request was written: it can't be, as it was given, or the connection took none | No |
| `NoAnswer` | All of the request was written, or a part, and the other side closed or was silent before the head was whole | **Yes** |
| `Head` | What came is not the head of an answer, or has over 16,384 bytes with those passed over, or is a 101 | **Yes** |
| `Body` | The body is cut short, late or malformed, or the head says its length in more than one way, or in none after a request that was written only in part | **Yes** |
| `Over` | The body is over `limit`, or the extensions and trailers of its chunks are over theirs | **Yes** |

**What Rattle checked:** the client does not panic, and is memory safe. That holds with the two `unsafe` calls in `unix_socket`
(`http/socket.rt`) too, which put a new socket in the place of another and close its first descriptor. What is not covered is which
file or socket a descriptor reaches after them: that is read from the code, and tested. The head of the request is made by
`write_request`, the length of the answer is judged by `length_of`, and chunks are joined by `Chunks::add`, so their contracts
hold here too. That is all: **no contract says which error is given, that a limit of time is kept, or that nothing is sent twice.**

**What is only tested** (`src/rattle-base/client.test.ts`, with `base-serve call` and `base-serve sign`): the bytes that are sent; the
answers that are read, whole and a byte at a time; each error in the table, and that there was one connection; the limit of time;
an answer that comes before the request was read, such as a 413; that a request signed through a signer passes `verifyDoorRequest`;
Docker's `/version`; and the way out through Caddy 2.10.2.

Also that 1,000 calls that worked and 2,000 that were refused, in one process, leave no descriptor open.

**What is not tested:** a `NotSent` from a connection that was made and then took no byte. In the tests each comes from a request that
can't be written.

- It writes `Host`, `Connection: close` and `Content-Length` itself. With one of these or `Transfer-Encoding` among the headers it
  gives `NotSent` and connects to nobody.
- If the request can't be written to its end, it looks for an answer in the time that is left, since a server may refuse a
  large body before it has read it. That answer has to say its length: without one, it can't be told from one that was cut by a
  reset, and is `Body`. A signer that took only a part of the message gives `NoAnswer`, whatever it sent.
- An answer from 100 to 199 is passed over, but for 101. After `HEAD`, 204 and 304 no body is read, whatever the head says.
- The names of the answer's headers are in lower case, and the body is as it came. What follows the body is not looked at.
- A signer's line has at most 1,024 bytes and one member, `signature`: `0x` and 130 hex digits in either case, given back as it
  came. A signer that sent nothing is `NoAnswer`. Anything else, and anything that came with the line after its end, is `Body`.
- Linux makes whoever connects to a Unix socket wait, without end, when too many wait already. Here that ends with `ms`.

### What is left to the caller

- **After `NoAnswer`, `Head`, `Body` or `Over`, not to take it that nothing was done, and not to send it again** unless twice does no harm.
  Find out first what became of it.
- **Any status from 200 to 599 is an answer, also a 502 from a proxy, and that does not say that nothing was done.** Caddy gives the
  same 502 when it could not connect and when the other side left after it had read the request.
- An answer with no length ends where its connection does, so one that was cut short can look whole. Whether the answer says what
  it has to say, such as whole JSON, is for the caller to see.
- To follow a redirect, or not. To look at the status and at `Content-Type`.
- To give a `limit` that it has the memory for, and an `ms`.
- To check the signature if that matters: whose it is, and of what. After an error of `sign_with` but the first two there may be a
  signature that the caller does not have.

### The way out

`deploy/egress/Caddyfile` is for a Caddy on the same machine that takes plain HTTP on three ports of 127.0.0.1 and passes it on over
HTTPS: to the door, to the facilitator, and to the RPC. It says which variables it reads. `charter-egress.service` runs it beside the Rattle host. What is tested: a
certificate that the machine does not trust gives a 502 and the upstream is asked nothing; the upstream gets its own name as
`Host`, and no `X-Forwarded-*` or `Via`; a proxy that the environment names is not used; an RPC path that is not set, or has a
query or anything else but letters, digits and `. _ ~ / -`, gives a 502 and nothing is sent; the RPC gets the path that is set, whatever
path and query the caller wrote; each call has a connection of its own and is made once; and when a call to the RPC fails,
no part of its address or path is in what Caddy writes. The cost of that is that a 502 leaves no trace in its log.

The tests bring their own authority in `SSL_CERT_FILE`, which Go reads in place of the machine's list. The file itself has no setting
for it, and none that leaves the check out.

## Files

`store.rt` keeps what a service has to keep, in two kinds of file: one JSON value that is replaced whole (`replace`, `load`), as
`LeaseStore` in `src/host/store.ts` has, and a JSON record on each line (`append`, `records`), as `GrantStore` in
`src/door/grants.ts` has. `lines.rt` is the part of the second that opens no file: `records` reads with its `parse`, and that
with `split`, and `append` writes what its `line` gives.

**What Rattle checked** (the contracts in `base/src/lines.rt`, with `base/specs/Lines.antt`):

- `split_joined`: lines with no line feed in them, each with one after it, are split into the same lines, the empty ones too, and
  the end is not torn.
- `whole`: of any text, the lines that `split` gives, each with its line feed, and then the torn end are the whole text. So no
  byte is dropped, and an end is called torn exactly when something follows the last line feed.
- `one_more`: a file whose end is torn or not, with what `line` gives after it, has the lines that it had, the torn end as a line
  of its own if there was one, and the new record's line. `one_line`: a record with well-formed values has no line feed in it.
- `reads_back`: from lines that were written of well-formed records, `parse` gives those records, in order, and none is lost.
- The code of both modules does not panic.

These speak of bytes in memory. **No contract says what is in a file, on a disk, or after a crash.**

**What is only tested** (`src/rattle-base/store.test.ts`), of what `store.rt` does to a file: that `LeaseStore` and
`GrantStore` read what it wrote, and it what they wrote; which errors it gives; the modes; a full disk; and that when it is killed
at any moment of `replace`, 500 times, the file has the old value or the new one. How `parse` treats a line that was not written
by `write` is tested too.

**What is not tested:** that anything is synced, since no test fails when a sync is left out; what happens when one fails, that of
the folder among them; the 64 MiB limit of `replace`; and a path with no folder in it, such as `f`.

**Killing a process does not test a power cut.** What was written is still in the memory of Linux then, and reaches the disk
later. That the calls which sync are made, and in which order, was looked at by hand, with `strace`. That the disk keeps what was
synced is taken from Linux and from the disk. No test here cuts the power.

| | What it does |
|---|---|
| `replace` | Removes a `<path>.tmp-rt` that was left, makes a new one with mode 0600, writes it, syncs it, renames it to `path`, and syncs the folder. After an error the old file is there, but for a failed sync of the folder, and the temporary one is removed if it can be |
| `load` | None only when no file has that name. A file that is empty or not JSON is an error |
| `append` | One write of the record and its line feed, and a line feed before them if the end is torn. Then it syncs the data. It makes a file with mode 0600 if there is none, and syncs the folder before the first record goes in. A write that took fewer bytes is the error `WriteZero`, and the next `append` ends what it left |
| `records` | Reads the file, ends a torn last line in it, and syncs its data before it gives the records. If it can't end the line, as on a full disk, or can't sync, that is an error. A record that lacks only its line feed is kept. A line that can't be read is lost, and counted. A line with nothing in it but space is passed over and not counted |

A file has at most 64 MiB (`LONGEST`). A longer one is refused before memory is taken for it, and `replace` and `append` refuse to
make one, since it could not be read again. What is read takes more memory than its bytes: a file of nothing but short lines or
short numbers takes many times its length. 64 MiB of the line `1` took 1,600 MiB in `base-check`, its answer included.

### What is left to the caller

- **One writer for each file.** Two calls that write one file must not overlap, in one process or in two. `records` is such a
  call, since it may end a line. Nothing locks. `load` may run beside a `replace`.
- **An `append` that gave an error may have put its record in the file all the same.** It is sure that nothing was written if the error
  is `FileTooLarge`, or came from opening the file or from syncing its folder. A failed sync of the folder has no kind of its own, so
  who can't tell it from one of the file takes it for that.
- **`records` shows what can be read, and not what is on the disk.** After an `append` whose sync failed, Linux may show the
  record and never write it, and no later success, of `records` or of another `append`, proves that it did. So give each record
  an id, append it again under the same one, and drop repeats when reading. Or stop, and treat the file as suspect. A record that
  a killed process wrote and did not sync is another case: `records` syncs it before it gives it.
- If the sync of the folder fails, which is the last step of `replace`, the error is given though the new file is in place. A
  power cut may then bring back the old one. The same holds after a process that was killed just before that sync, and `load`
  syncs nothing.
- To look at how many lines `records` lost. It is not an error.
- A record has to be well formed, which is what `read` gives, or it may be lost when it is read. And it has to be an array or an
  object: `12` is what is left of a `123` that was cut short.
- To look at the shape of what comes back: any JSON is a record.
- To make the folder, and to sync the one that it is in, or a power cut may take the new folder with all its files. The same goes
  for the name of a file of records that something else made: `append` syncs the folder only while the file is empty.

### Where it differs from the stores in TypeScript

| | Here | `LeaseStore`, `GrantStore` |
|---|---|---|
| Sync | Before each call returns | None. Of the stores in `src/door`, only the two of the referrals sync, and not their folder |
| A line that is not UTF-8 | Lost, and counted | Read, with U+FFFD in place of the bad bytes |
| Lines that are lost | Counted | Passed over in silence |
| A line of space that is not ASCII, such as U+00A0 | Lost, and counted | Passed over, as any space |
| A record that is JSON and not a grant | Given to the caller | Passed over |
| JSON that `JSON.parse` takes and `read` does not (above) | Lost, or an error of `load` | Read |
| The folder is not there | `NotFound` when writing | It is made |
| A file of records in a folder that may not be entered | An error | `GrantStore` takes it for no file |
| A file over 64 MiB | An error | Read |
| The temporary file | `<path>.tmp-rt`, and one that is left is removed by the next `replace` | `<path>.tmp-<pid>`, which stays |

## charter-host

The host in Rattle. It can take the place of `src/host/main.ts`, one server at a time: `docs/ops.md`, "Switching a server to the Rattle host", says how, and how to see which one runs. It reads the same env file, so that one can take the place of the other, and
the same `leases.json` and `homes.json`. It has every route that the door uses, takes the door's payments, and keeps leases, boxes and homes by itself. It answers the web names of
homes. It does not collect what it charged: that is `charter-host collect`, in TypeScript, which has the claim key. Only one host may run on a data folder. **The program does not check that**: its unit takes a lock on the folder first.

| Command | What it does |
|---|---|
| `charter-host run` | Serves on 127.0.0.1 at `CHARTER_HOST_PORT`. It exits with 1 when a setting is wrong, and names it, or when the channel records can't be made ready |
| `charter-host run` with `--test-door <address>`, `--test-docker <socket>`, `--test-times <wait> <held> <abandoned>`, `--test-gib <bytes>`, `--test-every <door> <sweep>`, `--test-web <answer> <request> <taken> <rate> <fresh> <idle>` | For tests: the door's address is given, so the host neither asks for it nor registers; Docker is at another socket, whose name has to end with `.test.sock`; other times for the locks on channel records; a GiB of a disk has fewer bytes; how often the door's address is read and old homes are removed; how long the web names wait, how fast a file has to be taken, and how long copies of files are fresh and kept. Times are in milliseconds. **Each is refused unless the name in `CHARTER_HOST_URL` ends with `.example`**, which nobody can have, so no host that a door can reach runs like this |
| `charter-host check [data folder]` | Reads the settings, or the records in a folder, by the same functions as `run`, and says how many there are of what, or why `run` would stop. It writes nothing, and takes no lock and no socket. Nothing it says is a renter's |
| `charter-host ask --test-docker <socket>` | The same Docker for `ask` |
| `charter-host ask [data folder [wait held abandoned]]` | Answers questions, below. Without `--test-docker` it opens no socket. The three are times of a lock in milliseconds, in place of 5000, 45000 and 60000 |

Until the door has said its address, every route that needs it answers 401 to everybody.

**What Rattle checked:** the code does not panic. Of `paid.rt`, which `build.sh` copies from `core/`, the contract that it has there, and of `payment::charge` what `host/specs/Charge.antt` says, under "Payments", below.
**No contract says who is let in**, or that a setting is read rightly. Of leases, `specs/Lease.antt` says what the names mean:

| Contract | What it says |
|---|---|
| `next_only`, of `lease::on_tick` | A tick is counted only if its index is the number of paid intervals. Then that number goes up by one, the paid time by the interval times the rate in force, from its end or for a first tick from now, and the rate stays. Whatever else it answers, the lease is as it was |
| `gives_back`, of `sleep::without_interval` | After a tick was counted so, and with the rate still the same, taking it back leaves the old number and the old time. A first tick had no old time: it leaves the time that the tick started from |
| `under_the_limits`, of `slots::may_open` | A yes means fewer leases than the limit, and for a home fewer homes than theirs |

No contract says that the leases are counted rightly, when a lease is due, when a disk may go, or anything about the files. Those are only tested.

**What is only tested** (`src/rattle-host/`):

- `admit.test.ts`: about 100 requests, sent as the same bytes to both hosts, and 5,000 random ones to the rule alone on both sides. Either both say
  the same, or the request is in a table below and Rattle refuses it. In none did Rattle let in what the TypeScript host refuses.
- `config.test.ts`: 10,000 random sets of variables. Either both refuse, or both give the same offer and the same settings, or
  the difference is in a table below.
- `paid-tick.test.ts` and `shared-records.test.ts`: under "A paid tick" and "The collector", below.
- `payment.test.ts` and `channels.test.ts`: under "Payments" and "Channel records", below.
- `rules.test.ts`: 300,000 random leases and homes through each rule of `lease.rt`, `sleep.rt`, `slots.rt` and `kept.rt`, with the times at each
  bound and one either side, and 2,000 chains of 50 steps, against the functions of `src/lease.ts`, `src/sleep.ts` and `src/host/`. It counts how
  often each answer came, so no rule passes for want of a case.
- `records.test.ts`: the two files, written by each host and read by the other, with members that neither knows at every level. Damaged files,
  writes that fail (no permission, a full disk, the second file after the first), and 16 threads at once.
- `boxes.test.ts`: what each kind of box is given and which jobs are refused, against `src/host/runner.ts`, with 5,000 random jobs and settings. And each
  call to Docker against a stand-in that is gone, slow, cuts its answers, or fails in every way that is known here.
- `homes.test.ts`: homes and their disks against `src/host/homes.ts` and `src/host/runner.ts`, on a stand-in for loop devices, volumes and Docker that both
  hosts share. A failure of every call, a host that is stopped dead at every call, and several requests at once.
- `whole.test.ts`: one life of a host, 73 requests, to `src/host/main.ts run` and to this one, each as its own process with a machine of its own. The answers, both files and the calls about
  boxes match. Then many opens at once for the last places, two at once for one tick, a full disk, a charge that fails, and a first try that outlives its hold on the channel.
- `rounds.test.ts` and `rounds-slow.test.ts`: starts on what a stop of the host, of Docker or of the machine left, a Docker that is silent, a disk out of sight, sleeps and wakes, the hourly removal, and the door.
- `killed.test.ts`, `killed-sleep.test.ts` and `killed-anytime.test.ts`: under "When a host is killed", below. `tries.test.ts`: under "Who takes an interval back".
- `real-host.test.ts`: a guard that lets a whole host see only its own boxes on a real Docker, on a stand-in, and with `CHARTER_REAL_DOCKER=1` one life of a home on a real Docker through it.
- `web.test.ts`, `copies.test.ts`, `site.test.ts` and `real-web.test.ts`: under "Web names", below.
- `soak.ts` is no test: it runs a host for an hour under a load that stays the same, and fails if an answer or a count is wrong. It fails too if the highest memory of the last third is over 10% above
  the highest of the middle third, or if it is ever above 32 MiB. Three of its five homes have a web server and two publish files, and their web names are visited all the while; what the copies
  of those files may take, 622 KiB, is added to the 32 MiB.
- `inspect.test.ts` and `docker.test.ts`, only with `CHARTER_REAL_DOCKER=1`: boxes on a real Docker, below. And `disks.test.ts`: homes on real loop devices.

The claim key's file is never opened: `CHARTER_CLAIM_KEY_FILE` has to be set, as for the other host, and is not looked at. The address comes from
`CHARTER_CLAIM_ADDRESS`, and nothing here can tell that it is the key's. The collector, below, can. If a channel on record names another claim address,
the host stops at start and says both, before it changes anything.

### Settings that it refuses

The TypeScript host takes these. The message starts with the name of the setting.

| Setting | Refused | Why |
|---|---|---|
| Any other name that starts with `CHARTER_` | Always, also when it is empty | It may be a name with a slip in it. The variables of `deploy/egress/Caddyfile` are such names, but for the two ports, so they need a file of their own |
| Any setting | With a character inside that is not printable ASCII, or a vertical tab at an end | JavaScript trims, lowers and matches these in ways of its own |
| `CHARTER_HOST_URL` | Unless it is `https://` in lower case, a name of letters, digits, `-` and `_` with a dot in it, or a public IPv4 address as four plain numbers, and maybe a port, and slashes. So no `xn--`, no IPv6, no user, no escape, no path that `URL` would drop | `URL` writes these in another way, and the door signs for the name |
| `CHARTER_DATA_DIR`, and `CHARTER_HOME_DIR` with homes | With a part that is empty, `.` or `..`, such as `/srv//data`, `./data` or `/srv/x/../data`. Slashes at its end are no part | `path.join` drops such parts, and after a link that can be another folder |
| `CHARTER_TICK_PRICE` | Over 2^64 - 1 | Money is 64 bits |
| `CHARTER_PROXY` | Unless it is `http`, `https`, `socks5` or `socks5h`, `://`, a name in lower case or an IPv4 address as four plain numbers, and maybe a port and one slash. So no user and no password | For a proxy on the host's loopback `URL` writes the address anew, and only for these forms is it known here how. The TypeScript host also starts with a text that is no address, and then every fetch job fails |
| `X402_FACILITATOR_URL` | Another than `https://facilitator.payai.network` | The way out has its address |
| `CHARTER_HOME_ONION` | On | There are no onion homes |
| `CHARTER_ANON_HS_DIR`, `CHARTER_ANON_PIDFILE` | Unless empty | Only onion homes use them. Homes with no `CHARTER_HOME_PUBLIC_HOST` are onion homes, so that is refused too |
| `CHARTER_CORE_PAID` | `off` and `shadow` | The rule is always on. Not set is the same as `on` here, where it is `off` for the TypeScript host |
| `CHARTER_CLAIM_ADDRESS` | If it is missing, or not in lower case or with its checksum | New: the TypeScript host does not read it |
| `CHARTER_EGRESS_DOOR_PORT`, `CHARTER_EGRESS_FACILITATOR_PORT` | If it is no port | New |

### Requests that it refuses

The body is judged before the signature, as by the TypeScript host. But a request that the door can't have sent is answered as soon as its head is there: one on a path that nobody has, and one of a lease without
the headers of the door in their form. Else strangers who send their bodies slowly would have the places among the connections that the door needs. Anybody can make headers in that form, so
what really keeps such bodies away is Caddy, which waits for the whole body first (`deploy/host/install-host.sh`; for a server that has Caddy already, `docs/ops.md`, "Before a switch: Caddy").
The TypeScript host has no limit of connections, so there slow strangers keep nobody out. Without those lines in Caddy, 128 of them do here.

| Request | TypeScript | Here |
|---|---|---|
| Any `Content-Encoding`, also on a GET | Unpacked, or passed over | 400 |
| `Content-Type` twice | The first counts | 400 |
| A POST with no `Content-Type`, or another than `application/json` | The body is not read, and the hash is that of the empty text | 400 |
| Another `charset` than `utf-8`, or another parameter of the type | Read, or 415 | 400 |
| A POST with no body | Read as `{}` | 400 |
| A body with a byte order mark, or that is not UTF-8, or has half of a surrogate pair, or is over 64 deep | Read | 400 |
| A GET with a body | Read | 400 |
| A signature with `s` in the upper half, with `v` as 0 or 1, or in capitals | Taken | 401 |
| A body that is no JSON, in a request without the headers of the door, `x-charter-door-sig` and `x-charter-door-ts`, once each and in their form | 400 | 401, and the body is not waited for |
| A path in capitals or with a slash at the end, such as `/V1/Offer` and `/v1/health/` | Taken | 404 |
| A lease's path with an escape that can't be read, such as `%zz` | 400 | Judged as any other: 401, or 404 for the door |

`DIFFERENT` in each test has the same lists. No other difference is known, but for those of the server and of HTTP heads, above.

### Payments

The door pays with x402's `batch-settlement` of `@x402/evm` 2.28.0: one channel for each host, and vouchers that it signs for a running total.
`payment::judge` says whether a payment is to be charged.

**What Rattle checked:** `payment::charge` gives a new total only if it is the old total and one price, is the number that was signed, is
within the channel's balance and is over what the host has collected. Where the old total comes from is not part of that: with no record it
comes from the voucher itself, and then the rule says nothing about earlier charges.

**What is only tested:** everything around the rule. That is how a payment is read, the channel's id, who signed, that the settings are this host's, and
which record is used. `payment.test.ts` gives 100,000 random payments, half of them wrong in one of 26 ways, to the library's own code for
servers and for facilitators, with a map in place of the chain, and to Rattle's `judge`. Whatever `judge` said yes to the library charged, to the same
total, and it asked for the facilitator exactly when the library did. Four processes share them, which takes 2 minutes. **No record is written there on
Rattle's side:** `reserve` and `commit`, which do the charging, have only the cases of `channels.test.ts`.

The facilitator is to be asked, by the library's rule, about each deposit, about a channel with no record, and about one whose numbers are more than
5 minutes old. Rattle then judges again with what the facilitator said. **Between two such questions the chain may change**, and then the numbers on
record are wrong for up to 5 minutes. A refund that was sent earlier can be mined, or the door's withdrawal can end, also while a payment is
reserved. The balance on record is then too high, and vouchers over the real one are taken. The library has the same 5 minutes.

The library takes these, or the TypeScript host with it, and Rattle refuses them. The door's own client makes none of them:

| Payment | Here |
|---|---|
| The door pays, and another key may sign (`payerAuthorizer`), or none is named | Refused |
| An amount that is not a text of plain digits: in hex, with a sign, a space or a zero before it, or a JSON number | Not read |
| An amount over 2^64 - 1 | Not read |
| A channel id, a salt or a signature in capitals, or a signature with `s` in the upper half or `v` as 0 or 1 | Not read, or refused |
| A number such as `3600.0` | Not read |
| A member that is not known, but for those in `accepted.extra` and in `resource`, which both pass over. `authorization` beside a voucher is one | Not read |
| A member twice, in any object. The library takes the last one | Not read |
| `extensions` with anything in it | Not read |
| `x402Version` 1 | Not read |
| Base64 with no padding, or bytes that are not UTF-8 | Not read |
| A refund, which the TypeScript host has the facilitator settle, or a deposit by Permit2, which it refuses later | Not read |
| A price of 0 | There are no such terms |

### Channel records

`channels.rt` keeps a record for each channel in `<data folder>/x402-channels/server/<id>.json`, as `FileChannelStorage` of the library does, since
the collector reads and writes the same files with the library. `channels.test.ts` has the library on the other side: for the same
payments the two write the same bytes, and members that are not known here stay. No contract says anything of these files.

- **A record that is there and can't be read is an error**, and never "no record". No payment on its channel is taken until somebody has looked at it.
- To change a record is to hold `<id>.json.lock`, write a new file and rename it. `reserve`, `commit` and `clear` wait at most 5 seconds for the lock.
- At start, before the port opens, every reservation is cleared, and the numbers of its channel are marked as stale. If a lock stays for
  5 seconds then, the host does not start. Only a channel with a reservation is locked for this. A program that dies with a lock leaves it, so a start in the next minute may fail, and a later one removes it.
- Every 10 seconds, and at start, locks older than 60 seconds are removed, so one that a dead program left lasts about 70 seconds at most. One that can't be removed is logged, and the others go.
- These times are constants, and no setting changes them. `charter-host ask` takes others, for tests.
- `reserve` is told whether there was a record when the payment was judged. If that is not so any more it gives `changed`, and the payment has to be judged again.
- The balance after a deposit is what the facilitator says of the settlement, or, if that is more, what it said before and the deposit. It may answer from
  an older block, and the money is in the channel by then, so a payment is not refused for that. **This trusts the facilitator's word that the deposit
  is settled.** If it is not, vouchers over the real balance are taken until the facilitator is asked again, which is within 5 minutes.

What a removed lock can do. The owner may only have been slow, and two programs then change one record:

- Rattle's owner looks again right before the rename, by the file's inode and by its own clock (45 seconds), and gives an error if the lock is not its own.
  Between that look and the rename there are some microseconds in which it can still be stopped, and then the other's change is lost.
- The library's owner does not look. It puts its record in place, and removes whatever lock is there, also another's.
- Two sweeps can find the same old lock. If a third program makes a new one after the first has removed it, and before the second does, the second removes
  the new one. Its age is read right before, so this too needs a stop of microseconds at the wrong place.

None of these can happen while everybody holds locks for less than a minute, and they are held for milliseconds.

| | The library | Here |
|---|---|---|
| A lock that stays | Waits without end | An error after 5 seconds |
| `commit` | Adds the price to what is there | Judges again, so a voucher that no longer fits is refused, and so is one that is not signed as the reserved one |
| What is collected (`totalClaimed`) | The facilitator's number goes over the record's, also when the collector claimed more since it answered | The larger of the two stays |
| The balance after a deposit | The facilitator's number, also when it is the old one | No less than what it said before and the deposit |
| After a payment that failed (`clear`) | The channel's numbers count as before | They are stale, so the facilitator is asked next. If that was the channel's first payment, the library deletes the record, and here one stays, with no reservation and stale numbers |
| A deposit that was settled, with no numbers from the facilitator | Keeps the old balance as if it were new | Adds the deposit, and the numbers are stale |
| A file with another name than a channel's, or an id in capitals | `list` reads it, and fails if it is no record | Passed over |
| A record that is JSON, with an amount or a time that is not in form | Used, or fails later | An error |
| A new record | Renamed | Synced to the disk first |

### A paid tick

`routes::paid` takes the door's payment for one interval. The lease is given to it as two calls: `credit`, which gives the time, and `take_back`.

1. Read the payment header and judge it.
2. If it says so, ask the facilitator (`/verify`), and judge again with its numbers.
3. Reserve the channel. If its record changed meanwhile, go back to 1, three times at most.
4. `credit`. If the lease says no (400 or more), end the reservation and pass on its answer.
5. For a deposit, have the facilitator settle it (`/settle`). If it says `settlement_pending` and names the transaction, ask once more, as the library does.
6. Charge the channel, and answer. If 5 or 6 fails: `take_back`, end the reservation, and answer 500.

No lock is held while the facilitator is asked. If the door hangs up after 3, the rest is done all the same.

**The facilitator** is asked over loopback, at `CHARTER_EGRESS_FACILITATOR_PORT`, with 90 seconds for each answer, as the library gives it, and 64 KiB. A yes of
`/verify` counts only with a status of 2xx, `isValid: true`, the door as the payer, and this channel's id beside the four numbers. A settlement is a yes
with a status of 2xx and `success: true`, unless it names no network, or another payer or network. Numbers beside a no are never used.

**After a deposit that failed** the money may be in the channel. The host then asks the facilitator about the next payment, which sees it. The door's
own client gets through this by itself: if the deposit is there it pays with a voucher alone, and if it is not it waits until the signature of the deposit
has run out, 5 minutes after it was made, and signs another.

**If the reservation can't be ended** the channel takes no payment, and with it no home on this host. That is logged as `can't free channel`, and the host tries again
each second until it can, logged as `freed channel`. The usual reason is the lock of a collector that died, which goes with a sweep, so within about
70 seconds. The reservation runs out by itself after 5 minutes, which ends the tries too, and a start of the host ends it.

`paid-tick.test.ts` has the door's real client (`doorPayer`) pay both hosts, and compares answers, records and what the facilitator is asked. No contract says
that these steps are done, or in this order. It differs from the TypeScript host here:

| | The TypeScript host | Here | Test in `paid-tick.test.ts` |
|---|---|---|---|
| `/verify` fails, can't be read, or says no with another status than 2xx | 402 with the reason, or 502 | 500 | `/verify fails` |
| `/settle` fails or says no, or the charge fails | 402 with a `PAYMENT-RESPONSE` that says no, or 502 | 500 with none | `after each failure the tick is taken back` |
| A yes of `/verify` that does not name the door as the payer, or a settlement that names another payer or network | Taken | A failure | `/verify fails`, `after each failure the tick is taken back` |
| A settlement with numbers that are not all there, not in form, or of another channel | Taken as they are | Charged, with none of them used: the balance is the one before and the deposit, and the facilitator is asked about the next tick | `a settlement is a yes by its status` |
| A settlement with a transaction of over 120 characters | Passed on | Charged, and the door is told of none | The same |
| Both `payment-signature` and `x-payment` | The facilitator may be asked, and the channel is reserved, before the 403 | 403 at once | `a payment header that comes twice` |
| A refund | Sent to the facilitator (`/verify` and `/settle`), and no tick | 402, as for no payment, and nobody is asked | `a refund on the tick route changes nothing` |
| A voucher over the balance on record, while the channel is reserved | 402 `..exceeds_balance` | 402 `..channel_busy`, since what is reserved may be a deposit that the balance does not have yet | `a deposit that is settled, and whose reservation can't be ended` |
| A reservation that can't be ended | Waits for the lock without end | Tries for 5 minutes | `a reservation that can't be cleared` |

### The collector

`charter-host collect`, in TypeScript (`src/host/collect.ts`), has the claim key and collects what this host charged: the TypeScript host's own code for
that, on the same records. The two run at the same time and share only the files. It also looks every 10 seconds for locks older than 60 seconds, and removes them.

`shared-records.test.ts` runs both on one folder: 5,000 ticks on 4 channels, a collection every 50 ms, and 30 kills of one or the other with `SIGKILL`.
The ticks of one channel need 125 deposits. A third of the kills are aimed at a program that holds a lock, and a third at a deposit that is being settled.
No total goes down, each tick that is accepted adds one price, all is collected in the end, and no tick is charged that was not credited, or was taken back. The locks have shorter times there. It prints its seed, and `SEED=<number>` takes that again, though the kills do not fall in the same place twice.

A tick that was credited and not charged when the host was killed stays credited. A next try for the same tick finds it there (`"duplicate": true`), and is charged. **The door makes no such try after a dropped
answer**: it takes the interval as possibly paid, books the loss, never sends that index again and stops the lease. It answers the renter of a tick that a host calls a duplicate with 409, and books what that cost as a loss
too (`tick` in `src/door/host-http.ts`, `payHostTick` in `src/door/server.ts`). So here a duplicate is paid for only when a try was refused with nothing charged.

### A whole host

`host.rt` is what the threads share. `leasing.rt` answers the door, `rounds.rt` does what no request asks for, each second and each hour, and `link.rt` asks the door who it is and registers. **No contract speaks of these**, but for
the three of leases above, that they call.

- **At start**: the settings, Docker's version, the records, the reservations on channels. Then every box of a lease that is over or asleep, and every box that does not run, is removed. If Docker does not
  give the list of the boxes, nothing is judged and it is asked again. **Only when all of these are gone, or marked as doubtful, is any disk attached**: a volume that was left names a loop device by its number, and after a start of the machine that number may have another home's
  disk. A home does not start while a box that may be on its device could not be removed.
- **A paid home that can't be brought back now** stays open and is tried again each minute: if its disk is not there, if Docker does not answer, if a file of the host can't be written, or if there is no
  image `charter-disk`. For any other reason it is closed as `host_restart`, as by the TypeScript host. One home's trouble holds up no other, but for the disks: they are attached one at a time, so a
  Docker that hangs there keeps other disks waiting, for up to 2 minutes each time.
- **A lease that is not up is sold no more time.** While it waits, and until Docker has answered since the start, each tick of it gets 503 with `not_up`, before anything is said of money (no 402), and again right before the tick
  would be counted. Nobody is charged, so the door books no loss, and the same tick is good once the home is up. Waiting never closes a lease. Its paid time runs on, and when that is over the lease ends like any other
  (`missed_tick`), with its disk kept.
- **A box goes only after the records say so.** If a close can't be saved, the box stays and the close is tried again: each second at the end of the paid time, else every 5 seconds, and in that case the lease counts as not up. If it has to be closed because its first tick was not charged,
  that holds while it sleeps too, and nothing that Docker says meanwhile takes it off the list.
- **The thread of the rounds never waits for Docker.** Whatever asks Docker has a thread of its own, so one call that hangs, for up to 2 minutes, does not keep the rounds from the other homes.
- **While no door is known nobody is let in**, so the door is asked again every 5 seconds until it has said who it is. After that it is read again every 10 minutes, and a failure leaves the last one, as in TypeScript.
- **No id is whole in the log**, only its first 8 characters: homes, leases, channels, boxes, images and transactions. All of it goes through `log` in `host.rt`, which does that, and the tests look at all that a whole host wrote. The id of a lease is the only
  key to it. An address stays whole, as in the log of the TypeScript host, which writes ids whole too. That one also writes whole transaction hashes, but where it collects, which this host does not do.
- **The log says how the host is**, in one line each time that it changes, and each hour: `state: the door is known, leases not up: 0`. `deploy/host/switch-host.sh` reads it. `/v1/health` is for everybody and says neither.
- **No lease is judged by a Docker that does not answer.** Only its words `No such container` say that a box is gone.
- **Order of locks**: `homes`, `telling` (for the file that tells a box its paid time), `tries`, `records`, then the small lists. None is held while Docker, the door or the facilitator is asked, but that `homes` works on one home at a time.

**Who takes an interval back.** A try of a tick is one request that found its interval counted, or counted it. It ends when its payment is charged, or fails. **An interval is taken back by the last try of its tick
to end, if one of these tries counted it and none was charged** (`tries.rt`). So when the first try takes over 110 seconds, and its hold on the channel runs out, and a second try finds the interval there and is
charged, the end of the first changes nothing. After a restart nobody knows of the tries before it, so what they counted stays, and a next try is charged for it.

**When a host is killed.** Two of the tests kill either host at each request that it makes to Docker or the facilitator during an open, a first tick of a home and of a job, a tick, one with a deposit, a sleep, a wake and a close: before it is done, and after it with
the answer lost. Then either host starts on what is left. In the third 128 kills fall at any time. In each case the paid home is there on its own disk for as long as was paid, no interval is charged twice, a next try of
the tick gets through, and keys whose open was cut off can open again. After this host starts, each home that runs has `startedAt` and its address, and a job that still runs is seen to end.

| What | The TypeScript host | Here | Test |
|---|---|---|---|
| At a start, a paid home whose disk is not there | Makes an empty disk, or closes the lease as `host_restart` if it can't be mounted | The lease stays open, and is tried again each minute. Its ticks get 503 meanwhile, uncharged | `a disk is out of sight at a start`, `a home waits for its disk until` |
| At a start, Docker does not answer | Each lease whose box can't be seen is closed as `host_restart`, or the start fails | After 2 minutes the host serves, judges no lease until Docker answers, and answers ticks with 503 | `Docker is not there at a start` |
| At a start, the door can't be reached | Asked again after 10 minutes, and until then everybody gets 401 | Asked again every 5 seconds, until it is known | `the door can't be reached at the start` |
| One box of which Docker gives an error at a start | The same | That lease waits, and the others go on | `one box of which Docker says nothing` |
| At a start, a file of a paid home can't be written | Closed as `host_restart` | As for a disk that is not there | `a fault of the machine's files alone` |
| A close that can't be saved | The box may go all the same, and the record says that the lease runs | The box stays, the ticks get 503, and the close is tried again | `a first tick, the box started, and nothing can be saved` |
| A host was killed after it started a box and before it saved that | The lease has no `startedAt` for good: no address, no sleep, and a job never ends | The next start writes it down | `killed right after the box started` |
| Boxes at a start of leases that are over or asleep | Stay, also running, if their removal failed or was cut off | Removed, before any disk is attached | `every old box goes before the first disk` |
| Many homes at a start | One after another, before the host serves | Side by side, but for their disks. It serves after 2 minutes at the latest, and goes on with the rest | `a removal that hangs at a start` |
| A box that could not be removed | Not asked for again | Asked for again until it is gone | `a box that Docker does not remove` |
| A create that got no answer | `boot_failed`. If Docker made the box all the same, it stays | The same answer. The box is removed after a minute, and before the next open of that home | `a create that got no answer` |
| An interval that was not charged | Taken back by the try that counted it, if the number is still the one it left | By the rule above | `the first try of a first tick takes so long` |
| A first tick whose box does not start, while another try of it was charged | The lease is closed as unpaid | It is closed as `boot_failed`, and the interval stays on record, so the disk is kept | `the box of a first tick does not start` |
| Jobs that run | One wait for each | At most 32 waits at once, of at most 20 seconds, so that with more jobs each has its turn | `more jobs than the host waits for` |
| A paid home that has no disk, when it is opened | A new disk | 200 with `closed` and `boot_failed`, and `disk_missing` in the log | `a paid home whose disk is gone` |
| A tick, or another change, while the records can't be written | 500 | The same | `a full disk` |

### Leases, homes and their records

`leases.json` and `homes.json` have the form that `LeaseStore` and `HomeStore` give them, and either host reads what the other wrote. Members
that this host does not know are kept, at every level, and come after those that it knows. When a home falls asleep or wakes its
`sleep` is made anew, by either host, and only then do such members of it go. `Records` in `records.rt` reads both files once, at
start, and keeps them behind one lock. A change works on the records themselves, notes what each step replaces, and writes the files, all under the lock. If
it is declined or can't be written, what it replaced is put back before the lock is let go, so nobody sees a change that was not saved. If the leases
can't be written after the homes were, homes.json is put back too. No change copies all of the records: leases are kept for good, and each thread that made
such a copy kept memory for it (`memory.test.ts`).

A file that is not there is empty. One that can't be read, or is not JSON, not a list, or has a record that is no object, stops the host at start
with the reason, and is left as it is. A second record with the same id takes the place of the first. All this is as in TypeScript, but for these:

| What | TypeScript | Here |
|---|---|---|
| A record whose member is not what `src/types.ts` says, such as an unknown `state`, a time that is no whole number from 0 to 2^53 - 1, `null` for a member that may be missing (but for `access`), an id that is not 32 digits of lower-case hex, or 16 for a home, a port that is 0 or over 65535, `false` where only `true` is written, a `layout` other than 2, `hoursPerPaidHour` of 0, or only one of `everyMinutes` and `awakeMinutes` | Read | The host does not start, and names the file, the record and the member |
| A damaged `homes.json` | The host runs, and fails each time that it looks at the homes | The host does not start. With no homes it is not looked at, as there |
| A file that somebody edits while the host runs | Counts at once | Not seen, and the next change writes over it. Stop the host first |
| The arguments of the job, in the record of a lease that is closed and was never paid | Kept | Taken out, `"args": {}`. Nobody reads them again, and anyone may open leases for nothing |
| An open while `leases.json` is over 8 MiB | Opened | 503 `records_full`, and nobody is charged. The door's probe gets it too, so the door stops offering the host. Ticks, sleeps and closes go on |
| Half of a surrogate pair alone in a `\u` escape, which a job may have, such as `"\ud800"` | Kept | Read as U+FFFD, and so written with the next change. The box got that too: Node gives docker the job as UTF-8, where such a half is U+FFFD |
| A tick, or another change, that would give a number over 2^53 - 1 | A rounded number is written | The tick is refused as `NoTime`, and any other change is not saved |
| Taking back an interval from a lease with none, or with less paid time than one interval | The number or the time goes below 0 | Nothing changes, and it says so |
| A number in a body for `/sleep` written as `1e3` or `60.0` | Read as 1000 and 60 | `bad_request` |
| A file with more than 64 arrays and objects one inside another, with bytes that are not UTF-8, or over 64 MiB | Read | The host does not start. The TypeScript host never writes the first two: a job's arguments are strings, and it writes UTF-8 |
| A write that failed | The next change writes one file | The next change writes that file again, and fails too while it can't |

A log line warns when either file is over 2 MiB, at most once a day. While `leases.json` is over 8 MiB no lease is opened, so that ticks and closes always have room: over 64 MiB no file is written. A
start with 8 MiB of small records took 130 MiB, and a tick 72 ms in place of 25.

### Boxes and Docker

`boxes.rt` says what the container of a lease is given, and `docker.rt` speaks to Docker at `/var/run/docker.sock`. The TypeScript host runs the
`docker` command for both. That command fills in settings that the socket does not, so `boxes::spec` writes them all out.

**What was compared:** `inspect.test.ts` makes each kind of box both ways on a real Docker, starts none, and compares all that `docker inspect` says: a fetch
job with a proxy and DNS, a Python job, a Rattle job, a home, a root home, a home with a web port, and the copy of the system folders. Then it takes each
setting out of our box, one at a time, and the comparison has to notice. Left out of it are the container's id and name, wherever they stand, and
`Created`. The variables and the binds are compared as sorted lists, because the `docker` command itself sends them in another order from run to run. Ours are
in the order of the TypeScript host's line, which is compared too. It was run with Docker 29.10.2. Taking one of these away changes nothing, since it says Docker's own default:
`RestartPolicy` of a job, and `NetworkMode` of a fetch job.

**`Missing`** is said only for a 404 with Docker's own words, `No such container: ` and the very name. A host closes a paid home when its box is gone. So a 404 for a
path or a version that Docker does not have, any other answer, and none at all are `Unavailable` from `running`, or `Refused` from calls that change something.

| Call | At most | Bytes of the answer |
|---|---|---|
| `ready` | 30 s for its two questions together, as in TypeScript | 4 MiB |
| `running`, `volume_device`, and the log in `run_once` | 30 s | 4 MiB, and 1 MiB for the log |
| `create`, `start`, `remove`, `volume_make`, `volume_remove` | 120 s | 4 MiB |
| `wait`, and the run in `run_once` | What the caller says. A `wait` that is over says that the box still runs, if the head of Docker's answer had come, and is `Unavailable` if not. The copy of the system folders has 120 s | 4 MiB |
| `copy_out` | What the caller says, as for `docker cp` in `src/host/site.ts` | The same |

Each call has a connection of its own, so a `wait` of days holds up no other.

| What | TypeScript | Here |
|---|---|---|
| A call to Docker, but `ready` and the copy of a home's files | Waits without end, and takes 64 MiB | The limits above |
| Docker older than 26, whose API is below 1.45, or one so new that it dropped 1.45 | Tried, and it may fail when a home is made | The host does not start, and `ready` refuses it. If Docker does not answer within 5 seconds at start, the host goes on |
| An image of `CHARTER_ALLOW_IMAGES` that is not on the machine | The `docker` command pulls it when a box is made | Nothing is pulled: the box is `boot_failed`. **Build or pull every image before the host starts** |
| `DOCKER_HOST`, `DOCKER_CONTEXT` and the context in `~/.docker/config.json`, which name another Docker, and `proxies` in that file, which adds proxy variables to every box | Read by the `docker` command | Not read: Docker is the one at `/var/run/docker.sock`, and a box gets the variables of `boxes::spec` and no others but its image's |
| A root home, when `CHARTER_RUNTIME` is not `runsc` | Refused when the home is made. One that was made before is started with the runtime that is set | Refused both times, as `boot_failed` |
| The copy of the system folders for a root home | Part of `create` | A call of its own before it, `boxes::seed`, so that no lock is held meanwhile. `create` without it is `boot_failed` |
| The container that makes this copy | Has no name of ours, and Docker removes it (`--rm`) | Is `charter-seed-<home>`, and the host removes it. If the host is stopped in the middle, the next copy for that home does |
| `result.json` that is not there | The error of the file system. Each caller takes any error alike | `bad_output` |
| `result.json` that grows over 8 MiB while it is read | Read | `bad_output` |

### Homes and their disks

A home's files are in an ext4 file system in `<homes folder>/<home>/disk.img`, a sparse file. A loop device shows the file as a disk, and the volume
`charter-home-<home>` mounts that device in the box. `homes.rt` makes and removes homes, one at a time in a host, and `disks.rt` has the disks. This program can't
start another, so it makes the file itself, and `mkfs.ext4` and `losetup` run in containers of the image `charter-disk` (`jobs/disk`), named `charter-disk-<home>`,
or `charter-disk-<home>-<time>` for `mkfs.ext4`. Each has no network, a read-only system, 1 CPU and at most 60 seconds:

| Tool | Runs as | Gets |
|---|---|---|
| `mkfs.ext4` | The host's user, with no capability | A new folder with the new file in it, and nothing else |
| `losetup`, to list or to let go | Root, privileged | `/dev` |
| `losetup`, to attach | Root, privileged | `/dev`, and the folder of the one home |

**No contract speaks of disks.** What the code does, and the tests look at:

- **A disk is formatted before it has its name.** The file is made in a new folder `new-<time>`, where one that is there is an error, and formatted there.
  Only then is it linked as `disk.img`, which Linux refuses if there is one. So `disk.img` is never given to `mkfs.ext4`, and one that this host made is whole.
- **A device is known by the device and inode number of the file behind it.** A path says nothing: `losetup` shows the one that its container saw, which is
  `/disk.img` for every home. Nor does the device's own number, which goes to another file after a restart of the machine.
- **Before each start of a box, `Homes::ensure` looks where the disk is now**, and makes the volume again if it is on another device. If a box has that
  volume, the open fails. Once the volume is there, it looks a second time whether the disk is on that device.
- **A home that was paid for never gets a new disk.** It was if its record has `paidOnce`, or a live lease on it has a paid interval, since `paidOnce` is written only when the first paid
  lease closes. If its disk is not there, that is `disk_missing`, and nothing is made or removed: the disk may only be out of sight. A removal writes `removing` in the record of a paid home, with the
  value of `lastClosedAt` or 0, before it deletes anything of its folder. So one that was cut off is told from a disk out of sight, and is finished, by the next removal or by an open with the same keys, which then makes a new home. Another value than `lastClosedAt` says nothing, and
  nor does the mark while a paid lease has the home.

| What | TypeScript | Here |
|---|---|---|
| A stop of the host, or of the machine, while a disk is made | Leaves a `disk.img` that has no file system, or half of one. The next open takes it for a disk, and the home does not start. Neither does it here with such a file: nothing here formats a `disk.img` | Leaves a folder `new-<time>`, which the next open of that home removes, unless the file in it was ever mounted and is not `disk.img` as well. A file too short to have a file system was never a disk |
| A paid home whose disk is not there, as when `CHARTER_HOME_DIR` is not mounted yet or names another folder | An open makes an empty disk, and the folder of the homes too. A removal deletes the record | `disk_missing`, with the home and the folder in the log. Nothing is made, and the record stays. While any home is paid for, a missing folder of the homes is not made for a new home either (`docs/ops.md`) |
| A removal, when the folder of the homes is not there | The record is deleted | `disk_missing`, also for a home that nobody paid for |
| The paid time of a home whose folder is not there | The folder is made | `boot_failed` |
| The time that a home has paid in all, `paidMs`, when the leases on record add up to less, as after an operator took old ones out | The smaller sum, so the disk may be kept for a day in place of a week | It never gets less |
| The member `removing` of a home's record | Not known. It is kept, and changes nothing | Read as above, and taken out when the home is opened |
| A disk attached twice | Takes the first device in the list | `boot_failed` with the reason, until all but one are detached (`docs/ops.md`) |
| A device that is read-only, shows a part of the file, or goes when its last user does | Used | `boot_failed` with the reason |
| A home that is to be removed while a box has its volume, or something has its device | The errors are passed over and the disk is deleted. Its space comes back when the last user is gone | Not removed. Disk and record stay, and the next removal tries again |
| A homes folder that can't be read | Other disks count as 0 when it is asked what fits | No new disk is made |
| A record that can't be saved when a home is made | The error is passed on. The new disk, its device and its volume stay | They are removed, or the error ends with `its new disk is left` |
| A root home that nobody paid for, whose disk had to be made again | Its record still says which system folders were copied, so they are missing | That list is emptied before the disk is made, and they are copied again |
| `mkfs.ext4` and `losetup` | The machine's own, `losetup` with `sudo`, with no time limit | Those in `charter-disk`. Without that image the host says so at start and goes on, and no home can be made, opened or removed. Another version of `mkfs.ext4` may turn on other features of ext4: that of Debian trixie adds `orphan_file` and `metadata_csum_seed` to what Ubuntu 24.04 has. Linux 6.8 mounts both |
| Onion addresses | Made if they are on | Never made, and the settings for them are refused, above. An `onion` that a lease's record has is kept |

### Web names

With `CHARTER_HOME_WEB_DOMAIN` each home has the name `h<its id>.<that domain>`. Caddy ends TLS, asks `GET /ask?domain=<name>` whether a name may have a certificate, and brings the requests to 127.0.0.1 at
`CHARTER_HOME_WEB_LISTEN_PORT`, or 7402. `web.rt` finds the home, `relay.rt` of the base passes the request to the home's own port and its answer back, `site.rt` reads what a home publishes, and `copies.rt` keeps
the copies of that. **No contract speaks of any of it.** Rattle checked that the code does not panic, and that a head which `relay.rt` starts from has no header with a line of its own in it, as under "HTTP heads and bodies". The rest is tested.

- **A request goes to one home or to none.** `Host` names it, and the request goes to 127.0.0.1 at the port that the home's record has. Before a byte is sent, and with the connection there already, the records are read again: if the
  lease, the port or what the address serves is another by then, nothing is sent. So a port that became another home's gets no request that was not for it.
- **The records are asked again every 2 seconds** while anything is passed, also when neither side moves. A home that is closed, asleep, off, or down while it waits for its disk or for Docker is cut off, and a client can tell a cut answer from a whole one if it speaks HTTP/1.1.
- **What is passed is written anew.** Heads are read by the rules under "HTTP heads and bodies" and written by their functions. Of a body only the bytes go on, in chunks of our own or with one length: no extension, no trailer, nothing after its end. Each request to a home has a connection
  of its own, so nothing can be left on it for the next.
- **Little memory.** One thread waits for both sides, and a side is read only when the other has taken what came before. 1 GiB each way, with a length and in chunks, took under 1 MiB more. The host with a flood of 256 connections took under 70 MiB.
- **Published files** come from Docker's archive of `/home/tenant/charter-public`. It is read in memory and nothing in it is opened: only regular files, only below that folder, and no hidden name but `.well-known`. One read serves all who wait for it, whether it fails or not, and those who ask in the 10 seconds after its end. A folder that did not change keeps its copy, also after a quiet time.
- **A renter can't keep other homes' files from being served**, and nor can two or three together. The copies of one home take 72 MiB at most, also while nobody asks and for as long as a client still takes a file, so those of three leave room for the longest
  read beside them. A home has one read at a time and 64 requests, of 3 reads and 256 connections (208 with few open files). When all copies together are at their limit, those that nobody takes a file from go first, and then the oldest of the home that holds the most. **Four homes can have all
  connections**, and so can one visitor who sends 64 slow requests to each of four names, and then the other names get 503 until one is free. Caddy's question has 8 places of its own then, and who fills
  all of those too, again and again, can keep it from an answer. While that lasts a name without a certificate gets none; names that have one are not touched, and nor is the main listener.
- **Values of headers with bytes from 0x80 up** go on both ways byte for byte (`wide.rt`): UTF-8 or Latin-1, as with the TypeScript host. Control characters but the tab are refused, and so is such a byte in a name, a method or a target. This is for the web names alone: the main listener and `base-serve` refuse it.

| Limit | |
|---|---|
| Connections | 256, and 8 more for `/ask` alone when these are taken, each for one answer and with a quarter of a second for its head. Fewer than 256 if Linux lets the program open few files: a third of what is left after 400. **At the usual 1024 that is 208, so give the unit `LimitNOFILE=4096`.** One more gets 503 |
| Requests at once to one home | 64. One more gets 503 |
| The head of a request; between two requests; requests on a connection | 10 seconds; 125 seconds; 1000 |
| Until a home's answer begins | 60 seconds, as in TypeScript. After that an answer may take any time, and may say nothing for as long as it likes |
| A whole request; a client that takes nothing of what waits for it | 5 minutes each |
| A client that takes a published file | 5 minutes, and a second more for each 8 KiB that it took (64 kbit a second on average). So at that rate a client gets all of 20 MiB, in 43 minutes, and none holds a copy for longer than 48 |
| An archive; the files in it; how many | 24 MiB; 20 MiB; 1000, as in TypeScript |
| Reads of folders at once; copies of one home; copies of all | 3; 72 MiB; 256 MiB. At a limit copies are given up, as above, and who still takes a file from one is cut off |

They share the records and the processors with the rest of the host, and nothing else. With 500 slow clients and a flood beside them, a paid tick, a sleep and a wake each took under 0.2 seconds.

`web.test.ts` sends one script of 85 steps to both hosts, with a home's own server behind them, and compares the answers and what the home saw. Then come what the two do in two ways, the limits, the times, bytes that could be read in two ways, a takedown in each of three ways, a port that changes hands, a real Caddy with the
site that `install-host.sh` writes, and the large bodies. `copies.test.ts` has the limits on copies, with renters who press against them. `real-web.test.ts` has a whole host with a real home under gVisor on a real Docker, through a filter that lets it publish one port on 127.0.0.1. `site.test.ts` compares 20,000 archives, three in four of them damaged, and 10,000 requests with `src/host/site.ts`.

The TypeScript host takes these, and this one does not:

| What | TypeScript | Here |
|---|---|---|
| A request, or a home's answer, that the rules of "HTTP heads and bodies" refuse: among them a control character in a header, a byte over 0x7e in a target or in the words after a status, two lengths that are the same, a target that does not start with `/`, `CONNECT` | Passed on, some of it | 400, or 502 for an answer |
| `Connection` that names `Host`, `Content-Length` or `Transfer-Encoding` | That header is dropped, and the rest goes on | 400, or 502 for an answer |
| An answer with 101 that nobody asked for | The request hangs or fails | 502 |
| Trailers, and extensions of chunks | Trailers are dropped | Both are dropped |
| `/ask` written in another way, such as `/./ask`, or with an escape in the name | Read as `URL` does | 404 |
| A path with `//` or `/\` at its start, for no home | Read as `URL` does, where what follows is a host | 400 |
| A request while another lease has begun in the same home | Goes on | Cut |
| A header that comes twice, on either side | Node joins the two with a comma (`Cookie` with `;`), and of some, such as `User-Agent` and `Server`, it drops the second. `Set-Cookie` stays as it is | Both go on, in their order, as they came: what they mean is for the home and the client to say |
| `Expect` with anything but `100-continue` | 417, and the home is not asked | The home gets it, and answers. `Expect: 100-continue` goes to the home from both hosts, which have answered it by then |
| How long a copy of the files is fresh | 10 seconds from the start of the read | From its end. A read may take 20 seconds |
| A home that is down while it waits for its disk or for Docker | Asked, and 502 | 503 |
| A size in an archive with space around it that is not ASCII, a length of a pax record in another form than digits, or a name over 4096 bytes | Read | The files can't be read: 503 |
| Any number of connections, requests to a home, and copies of folders | | The limits above |
| A read of the folder that failed | Tried again by the next request | The same, but not in the second after its end |

### Questions

`charter-host ask` reads no setting. Only `l`, `t`, `O`, `d` and those about channel records open files, the last in the folder that it is given, and only `0` opens a socket. A question and an answer have the form that they have for
`base-check`, below.

| Operation | What it does | Refusals |
|---|---|---|
| `o` | The offer, for `[[[name, value], ..], free, now]`: variables, how many homes are free or null, and the time | `shape`, or what is wrong with a setting |
| `s` | The settings that the same variables say, with the names of `HostConfig` in `src/host/config.ts` | The same |
| `a` | The body of a request that is let in. A line with `[origin, door, now]`, where `door` is an address or null, comes first, then the head of the request, then its body | `shape`, `head`, `bad_request`, `not_door` |
| `p` | What a `payment-signature` header says | `None` |
| `c` | A channel's id, for its settings | `shape` |
| `v` | Who signed a voucher, for `[id, total, signature]` | `None`, `shape` |
| `g` | The new total by the rule alone, for `[old, price, signed, balance, claimed]`, all as text | `amount`, `balance`, `claimed`, `shape` |
| `A` | What the host asks to be paid, for the terms `[door, payTo, claim address, price]` | `None`, `shape` |
| `J` | The new total, or `ask` when the facilitator has to be asked, for `[terms, record, seen, now, header]`. `seen` has the four numbers that the facilitator gives, as a record has them. It and the record may be null | `terms`, `channel`, `amount`, `receiver`, `claimer`, `token`, `delay`, `payer`, `signature`, `balance`, `claimed`, `unreadable`, `None`, `shape` |
| `B`, `C` | The record of a channel, or null; all of them, each as `[id, record]`, with null for one that can't be read | `folder`, `unreadable`, `file`, `shape` |
| `D` | Reserves, for `[terms, whether there was a record, seen, now, header]`, and gives the reservation's id | Those of `J` and `B`, `ask`, `busy`, `changed`, `locked` |
| `E` | Charges, for `[terms, settled, now, header, reservation]`, and gives the new total | Those of `D`, `not_reserved`, `other_payment` |
| `F` | Clears one reservation, for `[id, now, reservation]` | `not_reserved`, `locked`, those of `B` |
| `G`, `H` | What is done at start, and every 10 seconds, for the time. How many were cleared and which can't be read; whose lock was removed and whose could not be | `locked`, those of `B` |
| `R` | What each rule says of a lease, and the lease after it, for `[lease, [[rule, argument, ..], ..]]`: each step works on the lease that the last one left. The rules have their names in TypeScript | `shape`, or the member of the lease that is wrong |
| `S` | A rule about places, homes or many leases, for `[rule, argument, ..]` | The same |
| `N` | The value of a text, as these two files are read | `not_json` |
| `l` | What `Records` says to each step, for `[folder, with homes, [[step, argument, ..], ..]]`. **It writes in that folder** | The same, or why the files can't be read |
| `t` | How many changes were saved and how many reads saw another thing than the file, for `[folder, threads, changes]` | The same |
| `P` | What Docker is asked to make, for `[[[name, value], ..], with web port, lease, home or null]` | The codes of `RunnerErrorCode`, or as `s` and `R` |
| `Q` | The same for the copy of the system folders, for `[home id, image]` | The codes |
| `X` | A proxy as a box reaches it, for `[proxy]`, or null if it is not taken | `shape` |
| `O` | The output of a job in base64, for `[data folder, lease id]` | The codes |
| `0` | What one call to Docker gives, for `[call, argument, ..]`: `{"ok": ..}`, or `{"bad": .., "why": ..}`. **It does what it says to the Docker of `--test-docker`** | `op` without that option, `shape` |
| `w` | The files in the archive of a published folder, `[[name, base64], ..]` | `too_big`, `bad` |
| `W` | The answer to a request for one, `[status, headers, base64]`. A line with `[method, target, state]` comes first, where `state` is `files`, `none` or `too_big`, and then the archive | Those of `w`, `shape` |
| `u` | Whether each step of some tries of one tick says that the interval is to be taken back, for `[[what, index], ..]`. `what` is `added` or `found` when a try begins, and `charged` or `failed` when it ends | `shape` |
| `d` | How many disks fit, for `["fit", free, pending, GiB of one]`, or what is free and what disks may still grow by, for `["room", folder]`. Bytes are written as strings | `shape` |
| any other | | `op` |

The call `homes` of `0`, for `[settings, MiB of a disk for each GiB of the settings, [[[step, argument, ..], ..], ..]]`, is one host with several requests at once, each a list of steps. **It writes in the folders of
those settings.** `R`, `S`, `N`, `l` and `t` are in `host/src/ask_rules.rt`, `d` and `homes` in `host/src/ask_disks.rt`, `P`, `Q`, `X`, `O` and `0` in `host/src/ask_boxes.rt`, `w` and `W` in `host/src/ask_site.rt`, and those about payments, `p` to `g` and `A` to `J`, in `host/src/ask/paid.rt`. To add one, add a line to `answer` in `host/src/ask.rt` and to this table. A test asks it with `askHost()`. To add a setting, add its name to
`KNOWN` and its line to `read` in `host/src/config.rt`, its values to `VALUES` in `config.test.ts`, and a row to `docs/env.md`. To add a
route, see `host/src/routes.rt`.

## charter-door

The part of the door that is in Rattle: the website. It gives the answers of the door in TypeScript (`src/door/server.ts`, with Express 5, `serve-static` and `send`) for the files of
`web/dist`, the three files of `/.well-known/` and `/v1/rattle-checks`. Caddy is to stand in front of it and to send it nothing else.

| Command | What it does |
|---|---|
| `charter-door pages` | Reads the website into memory, writes one line, and serves until it is stopped. It exits with 1 when it can't, and says why |
| `charter-door health <port>` | Exits with 0 if `GET /robots.txt` on that port of 127.0.0.1 gives 200 within 3 seconds, else with 1. So also with 1 while each of the 128 connections is taken, though the website is up for those who have one |
| `charter-door pages --test-limits <connections> <requests> <head ms> <idle ms> <taken ms> <least rate> <day ms>` | For tests: the same with stricter limits. It exits with 1 if one of them lets a client have more than the real one, or if the address is not one of this machine |

| Setting | |
|---|---|
| `CHARTER_PAGES_ADDRESS` | An IP address and a port, such as `0.0.0.0:3702` |
| `CHARTER_PAGES_DIR` | The folder with the website |
| `CHARTER_RATTLE_PAGE` | `on` serves `/rattle` and its rows. With anything else they are 404, as in the other door |
| `CHARTER_REQUEST_LOG` | `off` for no request log |
| `CHARTER_PAGES_LOG_DIR` | The folder for the request log. Needed unless that is off |

**Any other name that starts with `CHARTER_` stops it at start**, also when it is empty. The message has the name and not the value. So the env file of the door, with the names of its keys, can't be given to it by
mistake. It has no key and no data, and calls nobody. It writes nothing but the two files of the request log.

**The files are read once, at start**, so no request reaches the disk: a path only chooses from a table of names. A new website needs a new start. There may be 2,000 files and as many folders, 16 MiB
in one file and 64 MiB in all, and a size is looked at before memory is taken for it. These stop it at start: more than that, no `index.html`, a file that can't be read, a symbolic link, anything else that is
neither a file nor a folder, a name with an ending that has no type in `door/src/files.rt` (only `LICENSE` may have none), a time before 1970, and a file of `/.well-known/` or of the rows that is not UTF-8. Names that start with a dot are passed over, since they are 404.

**What Rattle checked:** the code does not panic. **No contract says which answer a request gets.**

**What is only tested** (`src/rattle-door/pages.test.ts`): that status, headers and body are those of the door in TypeScript, over raw sockets and on the same files. `Date`, `Connection` and `Keep-Alive`
are not compared, and nor is the order of the headers. The requests: every file by `GET` and `HEAD`, conditions, ranges, over 400 hostile paths, and 3,000 random requests with random conditions. Also 300 files with random times, since
the tag of a file has its time in milliseconds as Node rounds it. That is right for times from 2004 to 2039.

Its server is its own (`door/src/serving.rt`), made of the parts of `base/`: a 304 or 204 says no `Content-Length`, where `serve` writes 0; a value with a byte over 0x7e is let in, as browsers send them; and
a client has as long as it needs for a large file, if it goes on taking it.

| Limit | In the program (`LIMITS` in `door/src/main.rt`) | Tested with (`src/rattle-door/limits.test.ts`) |
|---|---|---|
| Connections at once. One more is **closed without an answer**, so that Caddy can ask the other door. A 503 would go to the visitor | 128 | 128, and 1 |
| Requests on a connection | 1,000 | 1,000 |
| For the head of a request | 10 s | 1 s |
| Between two requests | 125 s | 1 s |
| For a client to take any of an answer, and the end of the last one | 30 s | 1 s, 2.5 s and 3 s |
| What it has to take on average, beyond that time | 8 KiB/s | 128 KiB/s |
| Lines of the request log that wait for the disk, and their bytes | 500 and 256 KiB (`ROOM`) | 500, where nobody took them |
| The file of the request log | 5 MiB | 5 MiB |
| How long one secret of the request log is used | A day of UTC | 1 s |

So the tests show that the code keeps the shorter times. Of the longer ones only the 10 and the 30 seconds were seen at work, in the measurements below.

**Memory.** No answer copies a file: it is sent from where it is. Linux keeps what was sent and not taken, and that counts as memory of the container, so the program has it keep no more than 128 KiB for a
connection. A connection has its place until its client took what was sent. One who does not is reset, so that nothing is left of it.

The buffers for all connections are made at the start, 68 KiB for each, and none of them grows: an answer with more than 20 KiB beside its file is sent in parts. Only the 301 for a folder can have that. It repeats the target
twice, escaped, so it may have about 98 KB. One head is taken apart at a time. So a connection holds nothing else while its client is waited for. Before that, 64 clients who asked very often with
heads of many lengths had the program killed for its memory. `src/rattle-door/memory.sh` measures it in a container of half a CPU and 64 MiB, as in service, which are 65,536 kB, with clients whose heads are nearly as long as may be:

| 500 clients at once, of whom 128 get a place | Highest of the container | A page beside them |
|---|---|---|
| Ask for the largest file and read nothing | 36,688 kB, of it 22,488 for the connections | Refused until they are cut off after 30 s, then after 1 ms |
| Never end their head | 13,532 kB | Refused until they are cut off after 10 s, then after 1 ms |
| Ask again and again, with heads of any length | 34,260 kB, of it some for the file of the log | Refused until one of them has had its 1,000 answers, then after 206 ms |
| Ask again and again for a folder, with the longest target | 29,260 kB | The same, then after 342 ms |

**More than 128 were not possible.** With places for 640, the 500 who read nothing took 132,936 kB, and 70,400 with an eighth of the room that Linux may keep for each. So whoever has every place keeps others out until
the times above are over, and their requests go to the other door.

### The request log

A line of JSON for each request that was answered, in `requests-pages.jsonl`, with the fields of the other door's log (`RequestEntry` in `src/door/reqlog.ts`) and by the same rules. Before the file would have more than 5 MiB it becomes
`requests-pages.jsonl.1`, in the place of the one before. The files have mode 0600. A line never has the address of a client, a query, a body, or an id: a segment of a path that has 32 or more hex digits
in lower case, and nothing else once it is decoded, is `:id`.

- `v` is 10 hex digits of the HMAC of the address, which is the last one in `X-Forwarded-For`, or that of the connection if there is none. The secret is 32 bytes of `/dev/urandom`, only in memory, and another each
  day of UTC and at each start. If it can't be read, a line has no `v`. The other door has a secret of its own, so **a code of one log can't be matched with one of the other.**
- **Lines can be lost.** No answer waits for the disk: one thread writes, and when 500 lines or 256 KiB wait for it, the next is dropped. So is a line that can't be written, as on a full disk. How many is written to the
  standard error, at most once a minute, with the next line that is written or fails. Nothing is synced, and the lines that wait when the program is stopped are gone. If the file ends in a part of a line, as after such a stop, it is cut
  back to its last whole line before the next is written. At most its last 256 KiB are read for that; if they have no line feed, it gets one.
- There is no line for a head that can't be read, which is a 400, for a connection that is refused a place, or for an answer that its client did not take.

**What is only tested** (`src/rattle-door/reqlog.test.ts`): that 301 requests give the same lines in both logs, but for the time, `ms` and `v`; that 3,000 random referrers have the host that `URL` gives; what `v` is; the change of files;
the end of a torn file; and that answers stay the same with a full disk, a folder that can't be written, and a disk that never answers. The lines differ here:

| | TypeScript | Here |
|---|---|---|
| A referrer whose host is not ASCII, also as escapes | `xn--..`, or escapes | No `ref` |
| One with an IPv4 address in another form than `127.0.0.1`, or an IPv6 address that ends in an IPv4 one | Written anew | No `ref` |
| One with a name in `xn--` that stands for nothing | No `ref` | The name |
| One of `file:` with a host, or with a host of more than 255 characters | The host | No `ref` |
| A method that Node does not know | 400, and no line | A line, with at most 20 characters of it |

### Many visitors

`src/rattle-door/visitors.test.ts` has 500 slow connections at once: the program never has more than 128 of them, a page comes within 2 seconds of the end of their time, and threads and open files are then as many
as before. `src/rattle-door/soak.sh` is a longer run, in such a container, with 640 requests a second of which one in ten is hostile (`soak.ts` lists them). It fails on one
wrong answer, on a broken line in the two files of the log that are there at the end (those before are gone by then), on a thread or file that is left, and if the highest memory of the last third of the time is more than 10% above that of the middle third. Two runs on 26 December 2026:

| | 20 minutes with 1 CPU | 5 minutes with half a CPU, as in service |
|---|---|---|
| Right requests, and hostile ones | 691,258 and 76,738 | 172,848 and 19,150 |
| Wrong answers | 0 | 0 |
| Right requests without an answer | 0 | 0 |
| The program's own memory, highest of a minute | 10.3 to 10.4 MB from the 7th minute on | 10.2 MB in the 5th |
| The container's, highest of each third | 24,128, 24,080 and 24,156 kB | 22,568, 23,784 and 23,876 kB |
| The container's, highest of a moment | 36.5 MB of 64 | 36.5 MB of 64 |

A hostile request may well end without an answer: that is not counted.

### Where the pages differ

| Request | TypeScript | Here | Why no page is lost |
|---|---|---|---|
| `If-Modified-Since`, `If-Unmodified-Since` or `If-Range` with a date in another form than `Sat, 26 Dec 2026 13:00:00 GMT`, such as `2026-12-26` | Read by `Date.parse`, which takes many forms | No date, so the whole file | Clients send back the `Last-Modified` that they got, which has this form |
| U+00A0 in a `Range` or a `Cache-Control` | Taken for a space | Not taken | No client writes it |
| A `GET` with a body | The body is read as JSON: 400 if it is none, 413 over 32 KiB | The page. The body is not read, and the connection closes | No browser can send one |
| Another method than `GET` and `HEAD`, but for `OPTIONS /v1/rattle-checks` | 415 for a `POST` that is not JSON, 204 for `OPTIONS` under `/v1/`, or the API's own answer | 404 | Caddy sends these to the other door |
| The API, `/mcp`, `/openapi.json` and `/moltbook` | Their answers | 404 | The same |
| A target with a `#`, or with a scheme and a host | The page | 400 | See "Where it differs from node:http". Caddy writes the target anew |
| A head of more than 16,384 bytes | 431 from Node, which counts nearly the same | 400 | |
| A client that takes nothing of an answer for 30 s, or after that less than 8 KiB/s on average | No such limit | Cut off | Caddy takes the answer, as fast as its visitor does. One who is slower than that loads the page again |

A test pins each row. What a server does with heads and bodies that are not in form is under "HTTP heads and bodies" and "The server". Not compared are HTTP/1.0, `OPTIONS *` and a request with `Expect`. No other difference
has been found by the tests and by `scripts/compare-pages.ts`.

## base-check

A question is one byte that names an operation, a length as 4 bytes with the lowest first, and that many bytes. An answer is
one byte, 0 for ok or 1 for refused, a length the same way, and the bytes, which for a refusal are its name. A length over
4 MiB ends the program with status 2, before memory is taken for it.

| Operation | What it does | Refusals |
|---|---|---|
| `j` | Reads JSON and writes it back | `Syntax`, `Depth`, `Utf8`, `Trailing` |
| `s` | The SHA-256 of the bytes, in hex | |
| `h` | The HMAC-SHA256 in hex, for `[key, message]`, both in hex in lower case | Those of `j`; `shape` for anything else |
| `m` | The door's message for a JSON array `[origin, method, path, body, ts]`: four strings and a whole number that is not negative | Those of `j`; `shape` for anything but five items of these types; `ts` for another number; `method` for one that is not ASCII |
| `g` | The value of a key, for `[value, key]`, written as `j` does | Those of `j`; `shape` for anything but a value and a string; `None` when `get` gives none |
| `b` | The bytes in base64 | |
| `B` | The bytes that base64 stands for | `Utf8`; `None` for a text that `decode` refuses |
| `k` | The Keccak-256 of the bytes, in hex | |
| `e` | Who signed, for `[message, signature]`: `0x` and 40 hex digits in lower case | Those of `j`; `shape` for anything but two strings; `None` for no signer |
| `E` | The same for `[digest, signature]`. The digest is `0x` and 64 hex digits in lower case | The same, and `shape` for another digest |
| `A` | Reads an address and writes it in lower case | `Utf8`; `None` for a text that `parse_address` refuses |
| `q` | The head of a request as JSON: `method`, `target`, `headers` as pairs, and `length`, which is a number up to 163,840, `"chunked"` or null | `Syntax`, `TooLong`, `Version`, `Conflict` |
| `p` | The same for a response, with `status` in place of `method` and `target` | The same |
| `w` | Writes a head: of a response for `[status, headers, length]`, of a request for `[method, target, headers, length]` | Those of `j`; `shape`; `None` for a head that it does not write |
| `c` | Joins chunks. The limit comes first, as 4 bytes, and in the answer how many bytes the chunks took. The answer is empty if they have not all come | `Syntax`, `TooLong`, `Conflict`; `shape` with no limit |
| `r` | Replaces a file: its path, a line feed, and the bytes. The answer is empty | `shape` with no line feed, and those of a file, below |
| `l` | The JSON that a file holds. The path is all of the question, and the answer is empty if there is no file | Those of a file |
| `a` | Adds a record: the path of the file, a line feed, and the record as JSON. The answer is empty | `shape`, those of `j` for the record, and those of a file |
| `d` | The records of a file, as `[[record, ..], lost]` | Those of a file |
| any other | | `op` |

The last four work on files under the folder that is the program's only argument. They are refused as `folder` without one, and
as `path` for a path that is empty, starts with `/`, or has a part `..`. A link in the folder is followed. An error of the file
has the name of its `ErrorKind`: `NotFound` (the folder of the file is not there), `PermissionDenied`, `IsADirectory`,
`InvalidData`, `FileTooLarge`, `StorageFull` or `WriteZero`, and `io` for any other.

To add one, add a line to `answer` in `check/src/main.rt` and to this table. A test asks it with `ask()`.

## Changing it

The programs run on x86-64 Linux with AVX2 only, and are built on the Rattle server, in about 8 minutes:

```sh
COPYFILE_DISABLE=1 tar --no-xattrs -cf - --exclude bin rattle core/src/rules/paid.rt core/specs/Paid.antt | ssh root@<server> 'rm -rf /root/charter-rattle/rattle && mkdir -p /root/charter-rattle && tar xf - -C /root/charter-rattle && /root/charter-rattle/rattle/build.sh'
scp 'root@<server>:/root/charter-rattle/rattle/bin/*' rattle/bin/
```

The tests in `src/rattle-host/` need the same tmpfs, and nothing else but for those with a real Docker, below. Those in `src/rattle-door/` need the tmpfs for one test, and a user that is not root for another. Those in `src/rattle-base/` need four things, or some of them skip: a user that
is not root, since root may read everything; a tmpfs of 64 KiB, in `RATTLE_SMALL_DISK`; Caddy 2.10.2, in `CADDY`; and Docker's socket,
which one test asks for `/version` and nothing else. From a copy of the repo with its
`node_modules` for Linux, all of it readable by that user:

```sh
docker run --rm --init --user 1000:1000 --group-add "$(stat -c %g /var/run/docker.sock)" -v /var/run/docker.sock:/var/run/docker.sock --cpus 6 --memory 6g -v "$PWD:/w:ro" -w /w -v <folder>/caddy:/caddy:ro \
  -e CADDY=/caddy -e HOME=/tmp -e RATTLE_SMALL_DISK=/small --tmpfs /small:size=64k,mode=1777 \
  node:22 node --test --import tsx 'src/rattle-base/*.test.ts' 'src/rattle-host/*.test.ts' 'src/rattle-door/*.test.ts'
```

`inspect.test.ts` and `docker.test.ts` need `CHARTER_REAL_DOCKER=1`, Docker's socket as a user that may use it, the `docker` command, the images `charter-home`, `charter-job-python` and
`charter-job-rattle`, a network `charter-home`, and in `TMPDIR` a folder that Docker sees at the same path. They pull nothing, publish no port, and touch no container and no volume but their
own, which are named `charter-stage3-t9-*` and go by their names when a test ends. So they may run beside a live host, which looks only for the names of its own
leases:

```sh
docker run --rm --init --user 0:0 -v /var/run/docker.sock:/var/run/docker.sock -v /usr/bin/docker:/usr/local/bin/docker:ro -v <scratch>:<scratch> --cpus 4 --memory 6g -v "$PWD:/w:ro" -w /w \
  -e CHARTER_REAL_DOCKER=1 -e HOME=/tmp -e TMPDIR=<scratch> --network none node:22 node --test --import tsx src/rattle-host/inspect.test.ts src/rattle-host/docker.test.ts
```

`disks.test.ts` and the second test of `real-host.test.ts` make real loop devices, and so are for the Rattle server only. They run with the same line, but for two things. They need the image of `jobs/disk` under the name
`charter-stage3-t9-disk` and no other, and `TMPDIR` has to be a folder under `/root/charter-stage3`. Its disks have 64 MiB. `real-disks.ts` stands between
the hosts and Docker: it gives containers and volumes names of the run, and lets a device be mounted or detached only if the file behind it has the inode of a file in
the test's own folder at that moment. Of `losetup` it passes the few commands that a home needs, word for word, and never `-D`. `real-disks.test.ts` tests that on a stand-in, with no Docker: run it
first after a change to `real-disks.ts`, since that server may have renters' disks. The second test of `real-web.test.ts` runs with the same line too, with `-e CHARTER_REAL_WEB=1` and `--network host`, since Docker publishes
the web server's port on 127.0.0.1:23000 of the machine. Its first test, on a stand-in, shows that no other port gets through. The TypeScript host's `sudo losetup` and `mkfs.ext4` go through it too. If something can't be cleaned up, the test fails and says what is left.

`src/rattle-base/built.test.ts` fails when anything here but this file, or either of the two files from `core/`, changed and `bin/` did not.

The programs also contain parts of Rattle's standard library, under Apache-2.0 (`core/LICENSE-APACHE`) and the licenses named
in Rattle's `NOTICE` at the commit in `bin/built.json`.
