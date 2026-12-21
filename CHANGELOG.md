# Changelog

## 0.4.1 (2026-12-21)

The embedded server tells the flow what clients do: writes and method
calls, which the flow can answer. Nothing changes for existing flows.

### Added

- **Embedded server: client writes and method calls reach the flow.** The
  server node has a second output. It reports every write a client makes to
  a node of the flow's namespace once the server accepted it (`msg.topic`
  `"write"`, with value, data type, user and client) and every method call
  (`"call"`). A method added with `msg.handler = "flow"` is answered by the
  flow: the call message carries `msg.callId` and `msg.command =
  "methodResult"`; the flow puts the output values in `msg.payload` (or a
  status in `msg.statusCode`) and sends it back. No answer within *Method
  answer* (default 10 s): `BadTimeout`. Before, a client's write changed the
  value without the flow noticing, and a method could only answer with
  default values or `msg.func`.
- **Embedded server: arrays.** `addVariable` creates an array variable
  (ValueRank 1) with `msg.arrayType = "Array"` or an array as initial value;
  clients can write index ranges. Before, an array value failed.

## 0.4.0 (2026-12-21)

Control from the flow: switch the OPC UA connection on and off, ask for its
state, and enable or disable PubSub publishers and subscribers. Nothing
changes for existing flows.

### Added

- **Switch the connection from the flow.** `msg.operation` `connect`,
  `disconnect` and `reconnect` on the client node switch the endpoint's
  shared connection on, off, or open a new session. Switched off, it stays
  closed for every node on the endpoint — no background reconnect, no
  operation reconnects it — until `connect`, `reconnect` or a new deploy of
  the endpoint; operations fail at once with `msg.error.code =
  "SWITCHED_OFF"` and the nodes show a grey *switched off* status.
  Subscriptions resume after `connect` without a new `subscribe` message.
  A pooled endpoint switches all its connections.
- **Connection status from the flow.** `msg.operation = "status"` reports the
  connection without connecting: state, session, connected since,
  reconnects, last error, the server's ServerState and time, and the load
  of the overload guard — for dashboards and watchdogs.
- **Enable and disable PubSub from the flow.** Publisher and subscriber take
  `msg.operation` `disable` and `enable` (Enable / Disable of OPC 10000-14):
  disabled, the publisher sends nothing, KeepAlives included, and the
  subscriber drops what it receives; both show a grey *disabled* status.
  After enabling, the publisher starts with a keyframe of all values. The
  subscriber got an input for this.

## 0.3.0 (2026-12-20)

A security and coverage release. The client verifies server certificates, the
embedded server gets security modes, users with roles and a list of trusted
clients, requests survive an overloaded server, and the OPC UA coverage grows
(history, alarms, deadband filters, company CAs, reverse connect, discovery).
`docs/opcua-conformance.md` lists what is covered, per part of the standard.

### Upgrading from 0.2.x

- **Node.js 22.13 or newer** (required by node-opcua 2.187 and later).
- **Secured client endpoints** (Sign, Sign & encrypt): trust the server
  certificate once under *Trusted servers* in the endpoint, or upload it
  there. Until then the connection is refused.
- **Embedded server:** clients that connect with Sign or Sign & encrypt must
  be trusted once in the server dialog under *Certificates*. Server nodes
  from 0.2.x keep anonymous write access and warn at deploy; restrict it
  under *Security → Anonymous access* and add users.
- A write the server refuses (also one item of `writemultiple`) and an
  unknown `msg.datatype` are errors now; before, they passed as success or
  fell back to auto detection (see *Fixed* and *Changed*). Flows that relied
  on that see them on the catch node.
- Under overload a request can fail fast with `msg.error.code`
  `SERVER_BUSY` or `SERVER_SLOW` instead of waiting (see *Fixed*).

### Security

- **Unknown server certificates are rejected.** With Sign or Sign and
  encrypt, the client used node-opcua's default PKI, which (in the version in
  the lockfile) accepted any server certificate: a server swapped for another
  one, or a man in the middle, went unnoticed. The client now uses its own PKI
  in `<userDir>/opcua-client-pki` and refuses a server whose certificate is not
  trusted. **Action needed after the update:** open each secured endpoint,
  check the certificate listed under *Trusted servers* (subject, ApplicationURI,
  SHA-1 thumbprint) and click **Trust**; or upload the server certificate in
  the endpoint, which trusts it. Admin routes:
  `GET /opcua-endpoint/server-certs`,
  `POST /opcua-endpoint/server-certs/trust` and `…/reject` (`flows.write`).
- The client PKI lives in the Node-RED user directory, i.e. in the `/data`
  volume in Docker, instead of `~/.config/node-opcua-default-nodejs/PKI`,
  which was lost with the container. On the first start the client
  certificate and trust lists of that folder are taken over, so servers that
  trust the client keep doing so.
- **node-opcua 2.179 → 2.196.** Fixes
  [GHSA-xggf-m53x-jc3f](https://github.com/advisories/GHSA-xggf-m53x-jc3f)
  (critical): in node-opcua's server, namespace-level role permissions failed
  open, so anonymous clients could write or call methods they should not
  reach. Relevant for the embedded `opcua-server` node. The server node now
  sets its session limit via `serverCapabilities.maxSessions` (the old option
  is deprecated in node-opcua; the editor setting is unchanged).
- Dev dependencies: mocha 12, ws 8.23 and transitive updates (cross-spawn,
  brace-expansion, serialize-javascript, semver, diff); `ip-address`
  override raised to 10.7.4. `npm audit --omit=dev` reports no findings.
- **Embedded server: security modes, users and roles.** The server node
  offers the modes chosen under *Security* (None, Sign, Sign & encrypt; the
  outdated Basic128Rsa15/Basic256 only on request), anonymous access *no
  access*, *read only* or *read and write*, and users with the role *read*
  (Observer) or *read and write* (Operator). The roles are enforced on every
  node the flow adds through the namespace's DefaultRolePermissions.
  Passwords are stored only as a scrypt hash. **New server nodes let
  anonymous clients only read.** A server node from before keeps anonymous
  write access and logs a warning at deploy until it is restricted. X509 user
  tokens are no longer offered (they needed a user PKI nobody could manage).
- **Embedded server: trusted client certificates.** node-opcua 2.196 no
  longer accepts unknown client certificates; there was no way to trust one
  except moving files. The server PKI now lives in
  `<userDir>/opcua-server-pki` (the `/data` volume in Docker) and is managed
  in the server dialog (*Certificates*): trusted and rejected clients,
  company CAs with revocation lists, and the server certificate (renew, CSR,
  install). On the first start the server certificate and trust lists of
  node-opcua's default PKI are taken over, so clients that trust the server
  keep doing so. **Action needed after the update:** clients that connect
  with Sign or Sign & encrypt and were not trusted before must be trusted
  once in the server dialog; review the trusted clients, since node-opcua up
  to 2.179 trusted every client automatically. All server nodes present the
  ApplicationURI of the shared server certificate, so strict clients no
  longer refuse a second server node (BadCertificateUriInvalid).

### Changed

- **Node.js 22.13 or newer.** node-opcua 2.187 and later require it; the
  package still declared Node.js 18. Node-RED 5 needs Node.js 22.9 anyway.
- **Tests on GitHub.** Every push to `main` and every pull request runs lint,
  the unit and integration tests on Node.js 22.13 and 24, the Docker function
  test suite and the editor dialog tests (`.github/workflows/test.yml`).
- **All edit dialogs share one design.** They load a common stylesheet and
  helper script from `resources/`: short labels that no longer wrap, one
  section style, units next to the field, explanations below it, and colours
  from Node-RED's theme variables, so the dialogs also work in dark themes.
- **Connect tries, reconnect delay and application name moved to the
  endpoint.** All nodes using an endpoint share one connection, but these
  settings sat on each client node and only the first node opening the
  connection counted; set on a method or event node first, the client's
  values were ignored. The endpoint's own value now wins. Values stored on
  client nodes by older flows still apply while the endpoint field is empty,
  and the client dialog points this out.
- **Endpoint dialog:** sections Security, Authentication and Connection
  behaviour. The policy is shown only for Sign and Sign and encrypt, and
  Basic256 and Basic128Rsa15 are marked deprecated. Authentication is one
  choice (anonymous, username and password, user certificate); only the
  chosen method is saved, so a leftover value of another method can no
  longer take precedence. The URL is validated; `${ENV_VAR}` is accepted.
- **Publisher dialog:** DataSetWriters are edited as a form (writer id,
  DataSet name, fields with data type, configuration version) instead of raw
  JSON. **Edit as JSON** still shows the array; properties the form does not
  show are kept. An invalid writer list now marks the node invalid instead of
  silently keeping the previous value.
- **PubSub connection dialog:** the three certificate fields reserved for a
  later mTLS feature are no longer shown, since they had no effect. Stored
  values are kept. Hints no longer mention internal planning phases, and the
  MTU hint says what the value does.

### Added

- **PubSub receive timeout.** A subscriber with a *Receive timeout* (ms) turns its
  status red and warns once when no matching message (a KeepAlive counts)
  arrives in time, and back when data returns. The setting was validated
  before but never evaluated.
- **Acknowledge, confirm and refresh alarms** in the event node:
  `msg.action = "acknowledge"`/`"confirm"` with an alarm message from the node
  (or `msg.conditionId` and `msg.eventId`), optional `msg.comment`;
  `msg.action = "refresh"` calls ConditionRefresh so a flow deployed after an
  alarm came up learns about it. Alarm events now carry `conditionId`,
  `conditionName`, `active`, `acked`, `confirmed` and `retain`.
- **More alarm actions:** `addcomment`, `enable`, `disable`, `timedshelve`
  (`msg.shelvingTime` ms), `oneshotshelve` and `unshelve`. The condition's own
  method is called when the server exposes one. Alarm events also carry
  `enabled`, `shelvingState` and `comment`.
- **Deadband and trigger for subscriptions.** `msg.deadband` with
  `msg.deadbandType` `"absolute"` or `"percent"` (of the EURange) and
  `msg.trigger` (`status`, `statusvalue`, `statusvaluetimestamp`) set a
  DataChangeFilter, which the server applies: fewer notifications for noisy
  values. A filter the server refuses is an error, and the filter is kept when
  the session is recreated. New operations `setmonitoringmode`
  (`msg.monitoringMode` disabled/sampling/reporting) and `settriggering`
  (`msg.links`, `msg.removeLinks`).
- **Historical access beyond raw values.** `history` with `msg.aggregate`
  reads the server's aggregates (ReadProcessed: Average, Minimum, Maximum,
  Count, Total, Interpolative, … per `msg.processingInterval`), with
  `msg.timestamps` the values at given times (ReadAtTime). New operations
  `historyevents` (stored events), `historyupdate` (insert, replace, update
  values; status per value) and `historydelete` (time range or single times).
  Continuation points are followed up to `msg.maxValues` and released after;
  a Bad history status is an error instead of an empty result.
- **`findservers`:** FindServers on a discovery server or the endpoint, and
  with `msg.onNetwork` FindServersOnNetwork of a LDS-ME. Discovery requests
  now present the same certificate and ApplicationURI as the session and end
  within the operation timeout.
- **Company CAs and revocation lists.** The endpoint dialog's *Certificate
  authorities* takes CA certificates and their CRLs: a trusted CA accepts every
  server certificate it issued. A missing or revoked CRL entry refuses the
  server as OPC UA requires (`BadCertificateRevocationUnknown`,
  `BadCertificateRevoked`), and each certificate error now says what to do.
- **Client certificate management.** The dialog shows the client certificate
  with its validity; it can be downloaded, renewed (same key and URI), or
  replaced by one a company CA signed from a CSR the dialog creates. The
  previous certificate is kept as `*.previous`. The endpoint warns at deploy
  when the certificate expires within 30 days.
- **Reverse Connect.** With *Reverse Connect* on the endpoint, the server
  dials Node-RED's listen port (OPC UA Part 6, 7.1.3), for PLCs behind a
  firewall. Several servers may share a port, told apart by their
  ApplicationUri. The session comes back when the server dials in again after
  a restart.
- **`docs/opcua-conformance.md`** lists which OPC UA client facets and
  conformance units are implemented, with the test for each, and which are
  not.
- **Batches follow the server's OperationLimits.** `readmultiple` and
  `writemultiple` with more items than the server's MaxNodesPerRead or
  MaxNodesPerWrite failed with `BadTooManyOperations`; they are now split into
  requests the server accepts, and the results come back in item order. The
  limits are read once per session.
- **NodeId picker.** Item, method, event and browser nodes have a **Browse**
  button that opens the address space of a deployed endpoint and fills in the
  chosen node. In the item node it also fills an empty name and data type; in
  the method node it fills the method's object.
- **Read arguments** in the method dialog lists a method's input and output
  arguments from the server and shows an example `msg.inputArguments`
  (admin route `POST /opcua-browse-client/method-arguments`).
- Event type suggestions in the event node, PublisherId suggestions in the
  subscriber node, and a check that the subscriber has at least one filter.
- The server dialog shows the endpoint URL clients connect to.

- **Function test suite (example `15 - Function Test Suite`).** 81 tests
  exercise every node and every client operation against the node-opcua test
  server, an embedded `opcua-server` node and an MQTT broker. The flow runs on
  its own after deploy and reports `PASS`/`FAIL` with the reason per test.
  - `npm run test:functional` (or `make functest`) runs it in Docker via
    `docker-compose.test.yml` and exits non-zero on a failed test.
  - Results are also served as JSON on `GET /opcua-functest/results`.
  - The flow is generated by `test/functional/build-flow.js`, which refuses
    to build a flow that leaves a node type of the package unused.
  - The *FT Node Overview* tab shows all 11 node types with the tests using
    them, and test N01 chains all nine flow node types in one pass. The runner
    checks the node types installed in Node-RED against the deployed flow.
- The test server keeps a history of `Dynamic.Ramp`, so HistoryRead can be
  tested against it.

### Fixed

- **The server worked on requests the client had given up on.** node-opcua
  tells the server it waits 15 s (the RequestHeader timeoutHint), while the
  client gives up after its 10 s operation timeout; an overloaded server kept
  working on abandoned requests. The hint is now the operation timeout plus
  one second.

- **An overloaded server brought the flow to a halt.** Every message went to
  the server at once. Polled faster than it could answer, the server queued
  them until answers took longer than the timeout; a timeout counted as a dead
  connection, the session was replaced (expensive for a server that is already
  overloaded), and messages arriving meanwhile waited for that reconnect. When
  the server recovered they were all answered at once, ~40 s late. The endpoint
  now limits the requests the server works on to what it answers in time
  (learnt from the answer times). A request that would wait longer than half
  the timeout fails at once with `msg.error.code = "SERVER_BUSY"` and is not
  sent; one the server does not answer while it answers others fails with
  `"SERVER_SLOW"` and the connection is kept. The node shows a yellow *server
  busy* status. Waiting for a connection and retries count against the
  message's timeout, so a read that timed out is no longer sent again after a
  reconnect. `npm run test:overload` measures this against a throttled
  OpcPlc.
- **A write the server refused was reported as success.** `write` and
  `writemultiple` sent the message on with a `Bad…` status code and no error,
  so a catch node never saw it. A refused write is now an error; the message
  still carries `msg.statusCode` (and for `writemultiple` the status of every
  item in `msg.payload`), and one refused item is enough to fail the batch.
- **An uploaded server certificate in PEM format broke the connection**
  (`Invalid certificate chain: block length exceeds buffer length`): it was
  passed on as PEM text instead of DER.
- **The client's ApplicationURI did not match its certificate** when the host
  name changed, for example with each new Docker container, and strict
  servers refused the session with `BadCertificateUriInvalid`. The URI is now
  taken from the certificate.
- **An event raised right after "Event subscription active" was lost.** The
  message went out before the server had created the monitored item; the node
  now waits for it.
- **Picking a method with Browse did not fill in its object.** Node-RED
  detaches the dialog below a second tray and re-attaches it only after the
  close animation, so the object field could not be found when the choice
  arrived. The picker now hands over the choice once the tray has closed.
- **An item row without NodeId vanished on save.** A row added with
  *Add item* that already had a name or data type but no NodeId yet was
  dropped without a word when the dialog was closed with *Done*. It is now
  kept, its NodeId field is marked red, a note explains it, and the node shows
  as incomplete until every row has a NodeId; the runtime skips such rows.
  Only a row nobody typed into is still discarded. The item list can no
  longer be collapsed out of sight, its NodeId column is wider, and *Add item*
  puts the cursor into the new NodeId field.
- **Opening and saving a dialog could silently drop a setting.** The item
  node's operation list lacked "readmultiple" and "writemultiple", and the
  client's operation list lacked "unregisternodes"; such nodes opened with an
  empty field, and saving cleared the value. Both lists now offer every
  operation, and any stored value a list does not know is kept.
- **The certificate upload fields showed the browser's native file chooser**
  on top of their hint text, because Node-RED's own input styles took
  precedence over the package's rule.
- The editor's address-space browser looked up built-in DataType names with
  the wrong key, so every variable's type needed extra server reads.
- **Two OPC UA servers, or a server and a client, failed on the first start
  of a fresh Node-RED user directory** with `Cannot find private key …
  private_key.pem`.
  - **Cause:** node-opcua shares one default certificate manager per process.
    Its `initialize()` returns at once while another caller is still creating
    the key pair, so the second instance read a key that was not written yet.
  - **Now:** `lib/pki-lock.js` runs every server start and every client
    certificate preparation of this package one after another. Once the
    certificate exists this costs a few milliseconds.
- **`registernodes` returned an empty list.** node-opcua resolves
  `registerNodes()` with the NodeId array itself. The manager read
  `registeredNodeIds` from it, which does not exist, so every call answered
  `[]` and the registered aliases never reached the flow. A following
  `unregisternodes` with that list then failed with `BadNothingToDo`.
- **The server's `deleteNode` command always failed** with
  `node.delete is not a function`. node-opcua nodes have no `delete()`; the
  node is now removed through its namespace.
- **Subscriptions survive a server restart or network drop.** Before this fix,
  data stopped for good after the server came back, while every node still
  showed a green "connected".
  - **Cause:** node-opcua restores the secure channel itself and then repairs
    the session. The manager's `after_reconnection` handler raced that repair:
    it opened a second session and closed the one node-opcua was repairing.
  - **Effect:** the repair then failed forever ("session has no
    userIdentityInfo"), and the replayed subscribes landed on a session that
    was still reconnecting ("Session is no longer valid").
  - **Now:** the manager waits for node-opcua's repair, which keeps the session
    and transfers or recreates its subscriptions in place. It only falls back to
    a full reconnect plus `session_recreated` when the repair ends with the
    session closed.
  - `opcua-client`, `opcua-event` and `opcua-browse-client` keep their
    subscription handles on `disconnected`, because those handles stay valid
    after an in-place repair. They are still rebuilt on `session_recreated`.
    Previously `unsubscribe` could not reach a repaired item that was still
    delivering data.
  - Requests that node-opcua fails when it abandons a session repair ("Failure
    during reconnection") now count as connection-lost and are retried.
- **Redeploying while the server is unreachable is fast and leaks nothing.**
  - **Endpoint unreachable at deploy:** closing waited out the in-flight
    connect, which node-opcua keeps retrying for about 40 s with the defaults.
    Node-RED gave up after 15 s ("Close timed out"). The manager's catch then
    armed a reconnect timer, so once the server appeared the closed manager
    connected anyway and opened a session that no node owned.
  - **Server gone while subscribed:** node-opcua holds `terminate()` until the
    channel is back, so closing a subscribed node hung indefinitely.
  - **Now:** `disconnect()` ends the manager's lifecycle. The in-flight client
    is disconnected, which aborts node-opcua's connect at once. The connect
    attempt, the `reconnect()` retry loop and the reconnect timer of that
    lifecycle stand down quietly instead of reconnecting. When offline, the
    client is disconnected before subscriptions are terminated, so the teardown
    settles immediately.
  - `opcua-client`, `opcua-event` and `opcua-browse-client` wait at most 2 s for
    their `terminate()` calls on close. node-opcua keeps a request it is
    holding queued, so it still runs if a shared connection recovers.
  - **Measured:** close went from 42 s to 4 ms with the endpoint unreachable,
    and from over 60 s to 2 s with a subscribed node and the server down.
  - `opcua-endpoint` detaches a released manager before awaiting its
    shutdown. The next deploy always gets a fresh manager, and a manager still
    shutting down no longer reports "disconnected" to the new nodes.
- An in-flight `connect()` that `disconnect()` cancels now rejects with
  "Connection closed" instead of resolving with a session that was already
  closed again.
- **A flow deployed while the server is offline connects once it is back,
  however long that takes.**
  - **Before:** the background reconnect gave up after `maxReconnectAttempts`
    (about 8 min with the defaults). A flow that only subscribes never sends a
    message that would trigger a connect, so it stayed disconnected until the
    next redeploy, for example after a PLC was switched off over a weekend.
  - **Now:** it keeps retrying while the connection is in use. The pause
    doubles from *Reconnect Delay* up to one minute, and a redeploy ends the
    chain.
  - **"Max Reconnects"** now only sets how often one connect attempt is
    retried. That also bounds how long a message waits for a connection.
- **A *Reconnect Delay* of 1000 ms or less no longer breaks every connect.**
  - **Cause:** node-opcua rejects a back-off whose maximum isn't above its
    initial delay, and that initial delay was fixed at 1000 ms.
  - **Effect:** with the editor's minimum of 1000 ms, every connect failed
    within milliseconds with "The maximal backoff delay…", even while the
    server was up.
  - **Now:** the initial delay follows *Reconnect Delay*.
- **An explicit 0 for "Max Reconnects" is kept.**
  - **Before:** `value || 10` turned 0 into 10, and the string `"0"` from the
    editor made the background reconnect stop at once. The editor's browse
    connection, meant to try exactly once, blocked for about 40 s on an
    unreachable endpoint.
  - **Now:** the manager parses the setting itself. When `reconnect()` falls
    back to this setting as its default, 0 counts as one attempt, so a node
    never ends up in an endless loop. Only an explicit `maxAttempts: 0`, such
    as the client's documented *Retry Attempts* = 0, still means infinite.
- The client's editor help now documents the connection-recovery settings.
- **A PubSub publisher redeployed on its own sends again.**
  - **Before:** the shared transport announces `connected` only once. A
    publisher deployed with "Modified Nodes", or added next to a running
    subscriber, joined after that announcement. Its readiness gate stayed
    closed, so every message was queued and nothing reached the network, with
    no error and a blue "idle" status.
  - **Now:** `opcua-pubsub-connection` tracks whether its transport is
    connected and reports `connected` to a callback as soon as it registers.
  - Only the current transport reaches the callbacks. A transport closed by the
    500 ms grace timer reported its `disconnected` late and could stall the
    publishers on its replacement the same way.
- **Large UADP messages over MQTT arrive.**
  - **Before:** the publisher splits a NetworkMessage larger than *Max Msg Size*
    into chunks on every transport, but only the UDP transport put them back
    together. Over MQTT each chunk decoded to an empty payload, so the
    subscriber emitted nothing, with no error.
  - **Now:** the reassembly moved to `lib/uadp-reassembler.js`. The UDP
    transport uses it unchanged, and `opcua-subscriber` uses it for UADP over
    MQTT. That transport also carries JSON, so only the subscriber knows a frame
    is UADP. A reassembled message may be up to 16 MiB; rejected chunks show up
    as `MQTT_REASSEMBLY_*` warnings.
- **Writes convert JSON message values to the declared DataType.**
  - **Before:** values went to node-opcua unconverted. Several types failed
    or, worse, arrived as something else with a `Good` status:
    - an `ExpandedNodeId` string was written as `ns=0;i=0`;
    - a `Variant` given as `{ dataType, value }` was written as `Null`;
    - a `DateTime` from an ISO string or an inject timestamp failed with the
      empty message `Error writing: `;
    - a `NodeId` string was refused;
    - an `Int64` could not be written back in the `[high, low]` form a read
      returns.
  - **Now:** `lib/opcua-variant.js` converts every write value, for `write`,
    `writemultiple`, method input arguments and the server's `addVariable` /
    `setValue`. A value that does not fit is rejected with an error that
    names the type and the value; `writemultiple` adds the item's NodeId. The
    accepted formats are listed in the README under *Value formats for
    writes*.
- **Arrays of structures (UDTs) are written correctly.**
  - **Before:** the whole array was handed to `constructExtensionObject`,
    which built one empty structure from it. The server answered `Good` and
    the array was replaced by a single default record.
  - **Now:** each element becomes its own ExtensionObject in an array
    Variant.
- **Structures can be written without a `dataTypeNodeId`.** It is read from
  the variable's DataType attribute (cached per session). In auto mode a
  plain object, or an array of them, is resolved the same way, so a UDT can
  be written with no type configuration at all. Method arguments still need
  `dataTypeNodeId`.

### Changed

- An unknown `msg.datatype` / item DataType name (e.g. a typo) is now an
  error. The client used to fall back to auto detection, method arguments to
  `Null` and the server's `addVariable` to `Double`, all without a word.
- A `ByteString` given as a string is now decoded as base64, the form OPC UA
  JSON, structure reads and PubSub JSON use. A string that is not valid
  base64 is rejected; it used to be written as its raw text bytes.

### Tests

- `test/opcua-client-manager.test.js` and
  `test/opcua-server-setvalue.test.js` cover the `registernodes` result and
  `deleteNode`. Both fail on the previous code.
- `test/ui/` drives every edit dialog in a real Node-RED editor with headless
  Chrome (58 tests: new-node defaults, every field and section, validation,
  save and reopen, cancel, NodeId picker, layout, theme, palette labels, and
  an open-and-save round trip of all package nodes). Run it with
  `npm run test:ui:docker` or `make uitest`. It found the method picker bug
  above.
- `test/editor-contract.test.js` checks the dialogs against the runtime:
  every operation is selectable, every dialog loads the shared resources and
  uses theme colours. `test/browse-client-method-arguments.test.js` covers
  the method-arguments route and the DataType lookup against a real server.
  An editor round trip in the browser (open and save all 135 package nodes
  of the function test flow, then deploy) changed no stored value and the
  suite still passed.
- `test/pki-lock.test.js` starts two `opcua-server` nodes at once in a child
  process with an empty node-opcua config directory. On the previous code it
  fails every time with `Cannot find private key`.
- `test/integration-datatypes.test.js` writes every converted type, nested
  structures, arrays of structures and type-less structure writes against a
  real in-process server and reads them back. 14 of its 17 cases fail on the
  previous code. `test/opcua-variant.test.js` covers the conversion through
  the OPC UA binary codec, and `test/opcua-server-setvalue.test.js` the
  server side.
- `test/integration-server-restart.test.js` restarts a real in-process OPC UA
  server under a live `opcua-client` subscription. It covers both node-opcua's
  in-place repair and the full-reconnect path forced by reads during the
  outage. The in-place case fails on the previous code with 0 values after the
  restart.
- `test/integration-redeploy.test.js` closes a flow against a real server in
  both failure modes. The first case closes while connecting, starts the server
  afterwards and asserts that no session appears. The second closes a
  subscribed client after the server went away. On the previous code these took
  41 s and over 60 s.
- `test/integration-offline-at-deploy.test.js` deploys a subscribe-only
  `opcua-browse-client` against an offline server, waits past the old give-up
  point and then starts the server. On the previous code it fails with
  "background reconnect stopped retrying"; it also covers the 1000 ms
  *Reconnect Delay* case.
- `test/pubsub-late-join.test.js` runs the real connection and publisher
  nodes: a publisher redeployed on its own, a second publisher on a running
  transport, and a late `disconnected` from a transport the grace timer closed.
  All three fail on the previous code.
- `test/pubsub-roundtrip.test.js` sends a 5000-character field over a real
  in-process MQTT broker and checks that it arrives in one piece. On the
  previous code it times out. `test/uadp-reassembler.test.js` covers the
  shared module.
- Unit tests for the lifecycle abort (in-flight connect, retry loop, offline
  teardown order), endpoint detach-before-await, and `terminateWithin`.
- The real-node test harness moved to `test/helpers/live-node-harness.js`.

## 0.2.0 (2026-08-28)

A connection-lifecycle and code-review release. The headline fix closes
**issue #17**; a full review of the client/server/editor layer (the PubSub layer
was already covered by `REVIEW.md`) surfaced a further 20 defects, all fixed
here. See `REVIEW-CLIENT-SERVER.md` for the complete findings with evidence.

Validated against a real Node-RED 5.0.4 / Node.js 24 container talking to the
bundled OPC UA test server over `opc.tcp`, not only the mock-based unit suite:
`14 - Full Suite Validation` (24 tabs, every shipped node, all three PubSub
transport/encoding combinations) passes 24/24, repeated redeploys hold the
session count flat, and a server-side session kill recovers on the first retry
with subscriptions intact.

**This release contains breaking changes** — see below before upgrading.

### Breaking

- **`opcua-server`: `msg.func` is now opt-in.** The `addMethod` command
  evaluates the JavaScript body in `msg.func` via `new Function()`. Unlike a
  Function node that code arrives with the **message**, so any upstream node fed
  from outside (`http in`, MQTT, …) was a remote-code-execution path into the
  Node-RED process. Enable **Allow method code from `msg.func`** under
  *Security* in the server node to keep using it; `addMethod` without `msg.func`
  is unaffected.
- **`opcua-client` / `opcua-browser`: `browse` now follows
  `HierarchicalReferences` only** — the same filter the editor tree and
  node-opcua's own default use. Passing a BrowseDescription object bypassed that
  default and returned *every* reference type, mixing `HasTypeDefinition` /
  `HasSubtype` links into the children of an address-space browse. Set
  `msg.referenceTypeId = null` to opt back into the old behaviour.
- **`opcua-client` / `opcua-browser`: `nodeClass` is emitted as a name**
  (`"Variable"`) instead of the raw `NodeClass` enum number, matching the Browse
  Client node.

### Fixed

- **Sessions leaked on every redeploy until the server refused new connections
  (issue #17).** `OpcUaClientManager.connect()` had no single-flight lock, but
  every consumer node calls `connect()` on the *shared* manager when its flow is
  deployed. All those calls passed the `isConnected` check in the same tick and
  each built its own `OPCUAClient` + session; only the last assignment survived
  in `this.client` / `this.session`, so every earlier session was orphaned —
  still open on the server, kept alive by `keepSessionAlive`, and invisible to
  `disconnect()`. With three client nodes a redeploy leaked two sessions, which
  accumulated until the server answered *"connection was rejected by the
  server"*. `connect()` now shares one in-flight attempt, `disconnect()` awaits
  a connect that is still running, a session refused after the secure channel is
  up tears that channel down, and `after_reconnection` closes the session it
  replaces.
- **The editor's browse connection had the same race.** Parallel expand requests
  in the address-space tree each built their own manager and overwrote the cache
  entry, orphaning the rest. Browse connections are now single-flighted per
  endpoint, a failed connect is not cached, and they are closed on runtime stop
  instead of lingering until the 60 s idle timer.
- **`opcua-server`: `setValue` only ever worked on `Double` variables.** The
  handler resolved the target type with `DataType[msg.datatype || node.dataType]`,
  but `UAVariable.dataType` is a `NodeId` object, so that lookup was always
  `undefined` and every datatype-less `setValue` silently became a `Double` —
  which node-opcua then rejected with *"the provided variant must have the
  expected dataType"*. The variable's declared type is now resolved via
  `addressSpace.findCorrespondingBasicDataType()`, with inference from the JS
  value as a last resort. An explicit `msg.datatype` still wins.
- **`opcua-server`: a fast redeploy could leave the port bound.** `startServer()`
  was fire-and-forget and `close()` did not await it, so a close landing between
  `new OPCUAServer()` and `await server.start()` made `shutdown()` fail while
  `start()` went on to bind the port — with no reference left to release it, the
  next deploy hit `EADDRINUSE`.
- **`opcua-server`: `addVariable` with `Byte` / `SByte` defaulted to `null`.**
  The `getDefaultValue` switch used `DataType.Int8` / `DataType.UInt8`, which do
  not exist in node-opcua (the names are `SByte` / `Byte`), so those cases fell
  through to `null` instead of `0`.
- **`opcua-browse-client` and `opcua-event`: subscriptions died after a
  reconnect.** The `session_recreated` handling that fixed issue #15 in
  `opcua-client` was never applied to these two nodes, so after a server-side
  session timeout they held handles bound to the dead session and silently
  stopped delivering. Both now drop the stale handles and rebuild on the fresh
  session; the Event node remembers its request for replay and stops replaying
  after an explicit `unsubscribe`.
- **`opcua-browse-client`: subscribe mode never connected on its own.** A flow
  whose only OPC UA node was a subscribe-mode Browse Client stayed at
  *"not connected"* forever, because subscriptions were only set up in reaction
  to a `connected` event that nothing triggered.
- **`opcua-event`: the configured event type was ignored.** It was read into a
  variable and then discarded — every event type was delivered regardless of the
  setting. It is now translated into an `OfType` where-clause, and an unknown
  type name is reported instead of silently dropped.
- **`opcua-browser`: recursive browsing produced no children.** The recursion
  compared `ref.nodeClass === 'Object'`, but `nodeClass` is a `NodeClass` enum
  value, so the comparison was always false and `children` was always `[]`. The
  walk now also carries a visited set, so a shared subtree cannot be traversed
  repeatedly.
- **`parseNodeId` truncated String identifiers containing `;`.**
  `ns=2;s=Line1;Motor` parsed to `Line1`, because the parser split on every `;`
  and took `parts[1]`. Only the first separator is significant now. A
  non-numeric namespace (`ns=abc;…`) is rejected instead of yielding `NaN`.
- **`PooledClientManager.write()` dropped `arrayType`.** The delegation forwarded
  only four of the manager's five parameters, so with `poolSize > 1` every array
  write silently degraded to a scalar.
- **`getEndpoints()` leaked its discovery channel** when the call threw — the
  `disconnect()` was not in a `finally`.
- **An operation timeout no longer costs a message.** `_withTimeout` already
  marks the connection dead, but the timeout message matched none of the
  connection-lost patterns, so the retry loop skipped the reconnect and failed
  the message outright; the *next* message then reconnected and succeeded.
- **`opcua-client`: `subscribe` now serialises ExtensionObjects** like `read`
  does, so a struct variable yields the same plain-JSON payload either way. The
  same applies to `readAttribute`.
- **`opcua-client`: unsubscribing the last item terminates the subscription**
  instead of leaving an empty one for the server to keep publishing keep-alives
  for.
- **Connection errors are surfaced in the Browser / Event / Method nodes.** They
  received the error object and dropped it, leaving a red status dot with no
  explanation anywhere.
- **`serializeExtensionObject` guards against cycles and unbounded depth** —
  this walks decoded network input, where an unbounded recursion would take the
  process down with a stack overflow rather than yielding a bad message.

- **`opcua-server` container was permanently `unhealthy`.** The service reuses
  the `nodered/node-red` image but replaces the entrypoint with the OPC UA test
  server, so it inherited that image's `HEALTHCHECK` — a probe of Node-RED's
  HTTP port that nothing in the container answers. Both compose files now
  override it with a TCP probe of port 4840. `docker-compose.yml` consequently
  upgrades `depends_on` from `service_started` to `service_healthy`, so
  Node-RED no longer races the OPC UA server's startup on the first deploy.
- **The dev stack had no MQTT broker.** The validation flows
  `13 - PubSub Full Validation` and `14 - Full Suite Validation` address one as
  `mqtt://val-mosquitto:1883`, and `README.md` told you to run them against
  `docker-compose.dev.yml` — which never provided it, so the MQTT PubSub tabs
  (T2, T3) could not pass as documented. `docker-compose.dev.yml` now ships an
  anonymous `eclipse-mosquitto` service under the service name the flows
  expect.

### Security

- **All six HTTP admin routes now require a Node-RED admin permission.** The
  certificate upload/list/delete routes (registered under both
  `/opcua-endpoint` and `/opcua-pubsub-connection`) and the two
  `/opcua-browse-client` routes had no `RED.auth.needsPermission` guard, so they
  stayed reachable unauthenticated even with `adminAuth` configured — allowing
  file writes under the user directory and OPC UA connections to configured
  endpoints. Writes require `flows.write`, reads `flows.read`; a pass-through is
  used where `RED.auth` is unavailable.
- **Certificate uploads enforce the extension whitelist on write**, not only
  when listing — previously anything could be written and would simply be
  invisible in the UI.
- **`msg.func` is opt-in** (see *Breaking*).
- **Dev private keys removed from the repository.** `data/opcua-certs/` held
  real RSA private keys for the dev container and is now git-ignored.
  ⚠️ They remain in the git history — rotate them if they were ever used
  anywhere but the local dev container.
- **`ip-address` pinned to `^10.5.0`** via `overrides` (reached through
  `mqtt` → `socks`), closing the SSRF / trust-boundary advisories. The remaining
  `npm audit` findings are devDependency-only (mocha's `diff` /
  `serialize-javascript`); the published dependency tree is clean.

### Added

- **`opcua-endpoint`: configurable operation timeout.** The manager always
  honoured `config.operationTimeout`, but nothing passed it in, so the 10 s
  default was unreachable from the editor. A slow batch read on a PLC could
  exceed it, which marked the connection dead and tore down an otherwise healthy
  session on the next message.
- **`opcua-endpoint`: the endpoint URL is validated at deploy time** instead of
  failing later as an opaque node-opcua connect error.
- **`opcua-endpoint`: the `reconnected` manager event is forwarded** to status
  callbacks; it was previously swallowed.

### Changed

- **Dependencies updated**: `node-opcua` 2.163 → 2.179, `mqtt` 5.15.1 → 5.15.2,
  `aedes` 1.0.2 → 1.1.1, `mocha` 10 → 11, `sinon` 17 → 22, `prettier` 3.8 → 3.9,
  `eslint` 8 → 9. `chai` stays on 4.x — 6.x is ESM-only and the suite is
  CommonJS.
- **`npm run lint` actually runs.** The repo declared the script but shipped no
  ESLint config at all, so it failed with *"ESLint couldn't find a configuration
  file"*; the glob also only covered `lib/*.js` and silently skipped
  `lib/transports/`. Added `eslint.config.js` (flat config) covering
  `nodes/`, `lib/` and `test/`, and cleaned up the ~35 findings it reported
  (dead imports, unused parameters).

### Tests

- `test/connect-single-flight.test.js` — the issue #17 leak, proven by counting
  opened vs. closed sessions across concurrent connects, redeploy cycles, a
  disconnect racing an in-flight connect, and a session refused after the
  channel is up. Plus the pool's `arrayType` forwarding.
- `test/opcua-server-setvalue.test.js` — `setValue` without `msg.datatype`
  against a **real** node-opcua server for `Boolean` / `Int32` / `String` /
  `Double`, the `Byte` / `SByte` defaults, and the `msg.func` opt-in gate.
- `test/node-reconnect-resilience.test.js` — `session_recreated` rebuilds for the
  Browse Client and Event nodes, subscribe-mode auto-connect, the event-type
  where-clause, and the editor browse-connection single-flight.
- `test/review-fixes.test.js` — `parseNodeId` semicolons, serializer recursion
  guards, the admin-permission guards and extension whitelist, the browse
  reference-type default, timeout classification, and `getEndpoints` cleanup.

### Documentation

- **`docs/MSG-SCHEMA.md` covered eight of the eleven shipped nodes.**
  `opcua-pubsub-connection`, `opcua-publisher` and `opcua-subscriber` shipped
  in 0.1.0, but the reference was never updated and still listed their fields
  under *"Reserved for v0.1.0 (PubSub)"* — reserving names that never
  materialised (`msg.dataSet`, an `amqp` transport) while omitting the ones
  that did. All three nodes now have real sections matching the
  implementation.
- **Every source citation in `docs/MSG-SCHEMA.md` pointed at the wrong line.**
  The repository-wide Prettier pass in this release shifted all 82 of them
  at once
  (`opcua-client.js:244` for an `Object.assign` that now sits at 343, and so
  on). Citations are now anchored to file + function name, which a reformat
  cannot invalidate.
- Documented three behaviours that the live runs made visible and the reference
  did not state: a Bad OPC UA status arrives in `msg.statusCode` and does **not**
  raise `msg.error` or trigger a Catch node; subscription value-change messages
  carry `msg.nodeId` but not `msg.topic` (unlike `opcua-event`); and array
  variables arrive as node-opcua typed arrays (`Int32Array`, `Float64Array`),
  which `JSON.stringify` renders as objects.
- Corrected the coverage cross-check: the documented grep finds 45 fields, not
  39, and structurally cannot see fields introduced as object-literal keys —
  the entire `opcua-subscriber` output message among them. The section now says
  so instead of implying the grep is exhaustive.
- `DOCKER.md`: documented the dev stack's third container and why the
  `val-mosquitto` *service* name is load-bearing, added troubleshooting entries
  for the healthcheck fix and for the first-run
  `Cannot find private key … private_key.pem` race, and normalised the v1
  `docker-compose` invocations to `docker compose`.
- `README.md`: the validation-flow instructions now name the broker requirement
  and warn that T5/T8/T9 are two-step tabs whose *check* inject needs the
  documented ~2 s gap — firing it immediately reports a failure that is only
  impatience.

### Known issues

- **First start on an empty Node-RED user directory can fail with
  `Cannot find private key … private_key.pem`.** Deploying a flow with several
  `opcua-endpoint` config nodes and/or an `opcua-server` node before node-opcua
  has written its default self-signed certificate makes every instance create
  that certificate in the same PKI folder at once; one wins and the others read
  a key that is not on disk yet. It is first-run-only and does not recur —
  restarting Node-RED clears it permanently. Not introduced by this release.

## 0.1.8 (2026-08-26)

### Changed

- **License changed from MIT to Apache-2.0.** Apache-2.0 is the license
  Node-RED itself uses. Compared to MIT it adds an explicit patent grant
  (section 3), keeps attribution intact downstream through the new `NOTICE`
  file (section 4d), and requires modified files to be marked as changed
  (section 4b). It remains fully permissive: commercial use, closed-source
  derivatives and forks are all still allowed.
- **`NOTICE` added** and verified to ship inside the npm tarball.
- **Contributing and fork guidance in the README.** Pull requests are welcome,
  including large ones — an issue up front means substantial work can usually
  land here instead of in a parallel package. Forks that are published under
  their own package name are asked to rename their Node-RED node type IDs and
  use their own palette category, so both packages can be installed side by
  side.

## 0.1.7 (2026-07-20)

### Fixed

- **`opcua-server`: `addMethod` works now (issue #16)** – every `addMethod` command used to fail with *"expecting a valid parent object"*, because the handler called `namespace.addMethod(options)` with a single options object while the node-opcua signature is `addMethod(parentObject, options)` with a resolved parent **node instance** as first argument. The handler now resolves `msg.parentNodeId`, validates it (must exist and be an Object/ObjectType — OPC UA does not allow methods directly under the standard Objects folder, so there is no `ObjectsFolder` default for this command; all failure modes produce clear error messages) and passes the node instance to node-opcua.
- **`opcua-server`: `addMethod` call handler is actually bound** – the previous code passed the handler as an `onCall` option, which node-opcua silently ignores, so a created method would have answered every call with `BadInternalError`. The handler (default or `msg.func`) is now bound via `method.bindMethod()`. A `msg.func` body additionally receives the `Variant`, `DataType` and `StatusCodes` constructors as parameters (`(inputArguments, context, Variant, DataType, StatusCodes)`) so it can construct its return value without module access.

### Tests

- Added `test/opcua-server-addmethod.test.js`: end-to-end coverage against a **real** node-opcua server and client — reproduces the exact issue #16 flow (`addObject` → `addMethod`), calls the created method over OPC UA (default handler and custom `msg.func` echo handler) and verifies all rejection paths (missing/standard-Objects-folder/unknown/non-object parent). Updated the mocked `opcua-server` unit tests to the real `addMethod(parentObject, options)` signature.

## 0.1.6 (2026-07-10)

### Fixed

- **`opcua-client`: subscriptions survive a server-side session timeout (issue #15)** – a subscribed variable used to stop delivering data after ~1 minute on servers with a short session timeout (e.g. Siemens S7-1200), and a later `subscribe` crashed with *"expecting a valid session"*. When the manager replaces the session on reconnect, the node-local `subscription` was left pointing at the dead session. The manager now emits a new **`session_recreated`** event whenever a fresh session replaces an old one (both the automatic `after_reconnection` path and a full `reconnect()`), and the client node transparently replays every active subscription on the new session — no re-`subscribe` message needed. `disconnected` now also clears the stale subscription handle so a subscribe arriving mid-outage cannot reuse it.

### Tests

- Added `test/opcua-client-resubscribe.test.js` covering the reconnect replay, that an unsubscribed topic is not replayed, and that a subscribe during an outage builds a fresh subscription; plus manager-level coverage for `session_recreated` / `_handleSessionReplaced()`.

## 0.1.5 (2026-06-28)

### Added

- **`opcua-item`: complete OPC UA DataType set** – the per-item **DataType** dropdown now exposes the full enum: the previously added scalars plus `ExpandedNodeId`, the structured `ExtensionObject`, and an *Advanced (rarely writable)* group (`DataValue`, `Variant`, `DiagnosticInfo`). The advanced types are offered for completeness — an incompatible value surfaces a server-side write error.
- **`opcua-item` / `opcua-client`: array (ValueRank) writes** – a per-item `[]` checkbox (or `arrayType: "Array"` on an item / `msg.arrayType` for single write) builds the Variant with `VariantArrayType.Array`, so array-valued nodes (e.g. `Int32[]`) can be written. The payload must be a JS array; the element DataType comes from the selected DataType or is inferred from the first element. Scalar behaviour is unchanged when the flag is off.
- **`opcua-item`: ExtensionObject DataType NodeId field** – selecting `ExtensionObject` reveals a **DataType NodeId** input (e.g. `ns=2;i=3003`), so structured-type writes can be configured entirely in the Item node UI (previously only via a function node setting `msg.items`). Reading ExtensionObjects still needs no configuration.

### Tests

- Added end-to-end coverage proving the **read** path serializes ExtensionObject values to plain JSON (`read` and `readMultiple`), plus array-Variant construction and arrayType/dataTypeNodeId passthrough from the Item node through the client to the manager.

## 0.1.4 (2026-06-28)

### Changed

- **`opcua-client`: resolved operation on every output** – every output message (including the error output) now carries the resolved operation in `msg.operation` — `"read"`, `"write"`, `"browse"`, `"method"`, `"history"`, … (lower-cased), or the more specific `"readmultiple"` / `"writemultiple"` when a batch ran. Previously only the multiple/subscribe variants set it, so a downstream **switch** node could not reliably branch on single read/write/browse. Existing flows are unaffected — the field is only added where it was missing.

## 0.1.3 (2026-06-28)

### Added

- **`opcua-item`: full OPC UA scalar DataType set** – the per-item **DataType** dropdown now covers all scalar types, grouped for readability: booleans/integers, floating point (`Float`/`Double`), text/time (`String`, `DateTime`, `LocalizedText`, `QualifiedName`, `XmlElement`) and binary/identifier types (`ByteString`, `Guid`, `NodeId`, `StatusCode`). Previously only 14 numeric/text types were offered. The DataType is used for writes only; reads always return the server's type. The item-row fields were also enlarged for easier editing.
- **`opcua-item`: optional Operation** – new **Operation** dropdown (Read / Write / Subscribe / Unsubscribe) sets `msg.operation` so the downstream client knows what to do without separate configuration. Default *don't set* preserves an existing `msg.operation` / the client's default operation.
- **`opcua-client` & `opcua-item`: unwrap single read value** – new **Unwrap single value** option (`unwrapSingle`, default off on the client; checkbox on the item node sets `msg.unwrapSingle`). When a read resolves to exactly one item, the scalar value is returned in `msg.payload` (e.g. `false`) with its metadata flattened onto `msg`, instead of a one-element array (`[{value:false, …}]`). `msg.unwrapSingle` overrides per message; reads of two or more items are unaffected.

## 0.1.2 (2026-06-22)

### Added

- **Benchmark & stress-test harness** (`test-server/benchmark.js`, `npm run bench` / `bench:quick`) – drives the real `OpcUaClientManager` against the bundled test server and reports throughput + latency percentiles + error counts for read / readMultiple / write, plus resilience phases (connect/disconnect churn and reconnect-under-load with forced session loss) and a subscribe stress phase. Steady-state phases must be error-free; the reconnect phase is judged on recovery rate.
- **`opcua-client`: connect on deploy** – new **Connect on deploy** option (`autoConnect`, default on) so the node establishes the shared connection immediately and its status reflects the real connection state instead of staying "not connected" until the first message.
- **`opcua-client`: bounded operation retry** – new **Operation Retries** (`maxOperationRetries`, default 3) and **Retry Backoff** (`retryBackoffMs`, default 100 ms, capped at 2 s) options. A connection-lost operation is now retried multiple times with exponential backoff instead of exactly once.
- **`opcua-endpoint`: optional session pool** – new **Session Pool** option (`poolSize`, default 1). With `poolSize > 1`, stateless operations round-robin across N sessions (`lib/opcua-pool.js`); subscriptions and registered nodes stay on the primary member. Default `poolSize 1` keeps the single-shared-session behaviour byte-for-byte unchanged.

### Fixed

- **Reconnect storm under high concurrency left ~0.2% of in-flight operations unrecovered.** Three changes drive recovery to 100% in the reconnect-under-load benchmark: (1) the client node's bounded retry above; (2) a reconnect cool-down in `OpcUaClientManager` (`reconnectCooldownMs`, default 250 ms) so a redundant `reconnect()` arriving right after a successful one — while still connected — is a no-op instead of forcing another teardown+connect that briefly flips `isConnected` to false under other operations; (3) wider connection-lost classification — `_isConnectionLostError()` now also matches the channel-teardown abort ("Transaction has been canceled because client channel is being closed") and `BadSessionClosed` / `BadSessionIdInvalid` / `BadConnectionClosed` / `BadSecureChannelClosed`, so those are retried rather than surfaced as failures.

## 0.1.0 (2026-06-13)

### Added — OPC UA PubSub (v0.1.0 milestone)

A complete, purely additive OPC UA PubSub Publisher/Subscriber layer — zero breaking changes to the existing eight Client/Server nodes. ([#13](https://github.com/blanpa/node-red-contrib-opcua-suite/issues/13))

- **`opcua-publisher` node** – references an `opcua-pubsub-connection`, declares one WriterGroup with one or more DataSetWriters (each bound to a PublishedDataSet), and publishes in **acyclic** (msg-driven: one `msg.payload` field map → one NetworkMessage) or **cyclic** mode (one `setInterval` per WriterGroup at `PublishingInterval`, sending a KeepAlive NetworkMessage when no field value changed between ticks). Encoding (`uadp`/`json`) is selectable; UDP rejects JSON at startup.
- **`opcua-subscriber` node** – references an `opcua-pubsub-connection`, declares one DataSetReader filtering on PublisherId/WriterGroupId/DataSetWriterId, decodes received NetworkMessages (UADP or JSON), and emits one `msg` per matched DataSetMessage with `payload` plus `publisherId`, `writerGroupId`, `dataSetWriterId`, `sequenceNumber`, `timestamp`, `statusCode`, `encoding`, `transport`, and `topic` (MQTT only). A ConfigurationVersion mismatch surfaces as a visible `node.error()` and is never silently dropped.
- **`opcua-pubsub-connection` config node** – owns the transport lifecycle with ref-counted acquire/release + a 500 ms grace timer (so rapid redeploys reuse the same socket), fans out `connected`/`disconnected`/`reconnecting`/`error` status to worker nodes, and reuses the drag-and-drop cert dropzone. `transportType` dropdown (UDP / MQTT) and a String/UInt16/UInt32/UInt64 PublisherId.
- **UDP-UADP transport** – `dgram` multicast with `reuseAddr`, multicast loopback, chunk reassembly (30 s expiry + 1000-entry overflow guard), and clean `socket.close(done)` teardown (no `EADDRINUSE` across 20 rapid redeploy cycles).
- **MQTT transport** – MQTT 5.0 with one-shot fallback to 3.1.1, `retain: false` hard-coded on data topics (not caller-overridable), topic-injection guard, and graceful `client.end(false, …)` close. Credentials via the Node-RED credentials block.
- **UADP binary encoder/decoder** (`lib/uadp-encoder.js`) – NetworkMessage + DataSetMessage codec with the full ExtendedFlags1/2 cascade, all PublisherId variants, three field encodings (Variant/RawData/DataValue), and sender-side chunking against a 1400-byte MTU. Verified across all 8 flag-presence combinations.
- **JSON encoder/decoder** (`lib/json-encoder.js`) – Part 14 §7.2.5 JSON NetworkMessage codec with deterministic field order and structured decode errors.
- **Config-object layer** (`lib/pubsub-config.js`) – validate+factory hybrids for WriterGroup / DataSetWriter / PublishedDataSet / DataSetReader with frozen returns and cross-field validation (e.g. `KeepAliveTime ≥ PublishingInterval`).
- **Round-trip + redeploy tests** – Mocha round-trip coverage for all three shipped combinations (UDP-UADP, MQTT-UADP via in-process `aedes` broker, MQTT-JSON), a 20-cycle redeploy acceptance test, and confirmation of the 8-combination UADP flag matrix. (Open62541 byte-for-byte reference capture is a tracked manual follow-up.)
- **Three example flows** – `10 - PubSub UDP-UADP Loopback` (self-contained, no external infrastructure), `11 - PubSub MQTT-UADP`, and `12 - PubSub MQTT-JSON`, all validated by the example-flow harness.
- **Two comprehensive self-asserting validation flows** (GitHub repo, target the bundled Docker test stack) – `13 - PubSub Full Validation` (9 PubSub scenarios) and `14 - Full Suite Validation` (24 tabs exercising every node, classic + PubSub). Both were run live against a real Node-RED + test server + MQTT broker with every tab reporting `PASS`.
- **README PubSub section** – configuration hierarchy, full `msg` shape, the UDP-only-UADP rule, and the multicast NIC-selection caveat.

### Changed

- **Unified palette presentation** – all draggable OPC UA nodes now share a single `opcua-suite` palette category and the same suite color (`#3a8cba`), so the Client/Server and the new PubSub nodes group and render consistently.
- **Example flows now ship in the npm package** – the user-facing example flows (`01`–`12`) are now included in the published package so **Import → Examples → node-red-contrib-opcua-suite** works after `npm install` (previously the whole `examples/` directory was excluded). Internal planning/review artifacts (`.planning/`, `REVIEW.md`) are excluded from the package.

### Fixed

- **Browse results capped at the server's per-browse limit (e.g. 100 items on S7-1500)** – Neither the client manager's `browse()` nor the browse-client editor tree followed OPC UA continuation points. Servers with a low `MaxReferencesPerNode` (the S7-1500 returns at most 100 references per Browse response) silently truncated the result. All browse paths (`opcua-browser`, `opcua-client` browse operation, and the `opcua-browse-client` editor tree including its unfiltered fallback browse) now call `browseNext` until the server has returned all references, with a safety cap against servers that never exhaust their continuation point. ([#14](https://github.com/blanpa/node-red-contrib-opcua-suite/issues/14))
- **Failed browses shown as empty folders** – A Browse response with a bad status code (e.g. `BadNodeIdUnknown`) was indistinguishable from a legitimately empty folder in the browse-client editor tree. The HTTP API now returns the status code as an error, and `OpcUaClientManager.browse()` throws instead of returning an empty list, so missing nodes (e.g. DBs without "accessible from OPC UA" enabled in TIA Portal) are diagnosable. ([#14](https://github.com/blanpa/node-red-contrib-opcua-suite/issues/14))

### Added

- **Continuation-point tests** – 11 new unit tests covering multi-page browses (100+100+42 references), `browseNext` keep-alive semantics (`releaseContinuationPoints=false`), the misbehaving-server safety cap, bad-status surfacing, and the fallback browse pagination.

## 0.0.7 (2026-04-18)

### Fixed

- **`opcua-server`: "expecting a valid port (number)" when changing the port** – Node-RED stores values from `<input type="number">` fields as strings in the flow JSON. The server node forwarded `config.port` (as well as `maxAllowedSessionNumber` and `maxConnectionsPerEndpoint`) directly to `node-opcua`, which validates the port strictly as a JS number and threw `expecting a valid port (number)`. The default `4840` worked because it came from a number literal in the code, so the bug only surfaced as soon as the user edited the port in the editor. All three values are now coerced via `parseInt(..., 10)` with a safe fallback to the defaults. ([#11](https://github.com/blanpa/node-red-contrib-opcua-suite/issues/11))

### Added

- **Regression tests for `opcua-server` config coercion** – 3 new unit tests verifying that string port from the editor is coerced to number, and that invalid/empty ports fall back to `4840`.

## 0.0.6 (2026-04-16)

### Fixed

- **Reconnect on low-level connection errors** – In addition to `"Session is no longer valid"` and `"Not connected"`, the retry path now also triggers on `premature disconnection`, `Secure Channel Closed`, `Server end point are not known yet`, `connection may have been rejected`, and `socket has been disconnected`. Previously these errors went straight to the catch block without reconnect and produced `msg.payload: undefined` in the debug panel. ([#9](https://github.com/blanpa/node-red-contrib-opcua-suite/issues/9))
- **Retry covers `ensureConnected()` failures** – The retry wrapper now also handles connection setup errors, not just errors thrown inside `executeOperation()`. This makes the recovery transparent when the first re-read after a server restart fails at the connect step.
- **Single-flight reconnect lock** – A shared `reconnectPromise` prevents multiple parallel `forceReconnect` calls when several messages (e.g. from a 2s continuous-read inject) arrive during an outage. Only one reconnect runs at a time; concurrent messages wait for it.

### Added

- **Infinite reconnect by default** – The retry loop now retries forever with exponential backoff (2s, 4s, 6s, … capped at 30s). Continuous-read flows recover automatically from server restarts of arbitrary length.
- **`Retry Attempts` setting** (Advanced Settings) – Configurable per node. `0` (default) = infinite; positive values bound the number of retries per message.
- **`Verbose Log` checkbox** (node settings) – Toggles `[warn]` logging of `Connection lost …`, `Reconnect attempt N/∞ failed …`, and `Reconnected to OPC UA server (attempt N/∞)` messages. Operation errors (`[error]`) are always logged.
- **Retry tests for new error patterns** – 2 new unit tests covering `"premature disconnection"` and `"Secure Channel Closed"` reconnect paths.

### Changed

- **`opcua.svg` icon** – Larger, vertically centered `OPC UA` label (font size 9 → 13, `dominant-baseline="central"`) for improved readability in the flow editor.

## 0.0.5 (2026-04-16)

### Fixed

- **Automatic retry on session loss** – When an OPC UA session becomes invalid mid-operation (e.g. server restart, network interruption), the client now automatically reconnects and retries the operation once instead of failing immediately. Previously the current message was lost and only the *next* message would trigger a reconnect. ([#9](https://github.com/blanpa/node-red-contrib-opcua-suite/issues/9))
- **Force full reconnect on retry** – The retry path now tears down and rebuilds the connection unconditionally (`forceReconnect`), fixing a race condition where `isConnected` could remain `true` with a stale session when multiple nodes share the same connection.
- **`hasBeenClosed` called as function** – `session.hasBeenClosed` in node-opcua is a method, not a property. The previous code treated it as a boolean, causing every session to appear closed (functions are truthy). Now correctly called as `hasBeenClosed()` with a fallback for property access.

### Changed

- **`opcua-client`** – Refactored input handler into `executeOperation()`, `forceReconnect()`, `ensureConnected()` and `isSessionInvalidError()` for cleaner retry logic. Node status transitions through yellow/reconnecting before returning to green/connected on success.

### Added

- **Session retry tests** – 12 new unit tests covering retry on read/readmultiple/write, reconnect failure, non-session error passthrough, reconnect counter reset, status transitions, and stale-session race conditions.
- **Integration tests** – 5 end-to-end tests with a real OPC UA server that verify session kill → reconnect → retry for read, readMultiple, write, and full Node-RED node flow simulation.

## 0.0.4 (2026-04-12)

### Added

- **Operation timeouts** – `OpcUaClientManager` wraps critical async work with configurable timeouts and clearer failure behaviour.

### Changed

- **`opcua-client-manager`** – Fallback reads for non-Variable nodes when the primary read returns `BadAttributeIdInvalid`; improved handling of invalid sessions during reconnect; read/readMultiple error propagation aligned with tests.
- **`opcua-client`** – Reconnect attempt counter resets on user-triggered messages to avoid stuck reconnect loops.
- **CI** – npm Trusted Publishing workflow uses Node.js 24 as required by npm for OIDC publishes.

### Fixed

- Edge cases around session validity and reconnect after connection loss.

## 0.0.2 (2026-03-16)

### Added

- **ExtensionObject support** – Full read/write support for OPC UA ExtensionObjects and structured types in `opcua-client` and `opcua-browse-client`
- **Address space browser enhancements** – Expose structured types and fields in the `opcua-browse-client` editor tree

### Changed

- **`opcua-browse-client`** – Significant rewrite for structured type browsing and improved editor UX
- **`opcua-client`** – Updated with new endpoint settings and ExtensionObject-aware read/write logic
- **`opcua-client-manager`** – Improved datatype detection, ExtensionObject serialization, and connection handling
- **`opcua-utils`** – Extended with complex value support and improved parsing


## 0.0.1 (2026-03-06)

### Initial Release

- **opcua-endpoint** - Configuration node for OPC UA server connections
- **opcua-client** - Read, write, and subscribe to OPC UA variables
- **opcua-item** - Define OPC UA items (nodeId, datatype)
- **opcua-server** - Expose Node-RED as an OPC UA server
- **opcua-event** - Subscribe to OPC UA events
- **opcua-method** - Call OPC UA methods
- **opcua-browser** - Browse the OPC UA address space (config node)
- **opcua-browse-client** - Browse the OPC UA address space (flow node)
- Shared connection management via `opcua-client-manager`
- Utility functions in `opcua-utils`
