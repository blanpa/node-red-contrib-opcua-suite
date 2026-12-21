# OPC UA coverage

Which parts of the OPC UA specification (IEC 62541, OPC 10000) the nodes of
this package implement, and which they do not: the [client nodes](#client-nodes),
the [embedded server](#server-node-opcua-server) and the
[PubSub nodes](#pubsub-nodes-opc-10000-14).

The specification is free to read at
[reference.opcfoundation.org](https://reference.opcfoundation.org/); the
profiles, facets and conformance units a product is certified against are
listed at [profiles.opcfoundation.org](https://profiles.opcfoundation.org/).

**This is not a certification.** Only the OPC Foundation's Compliance Test Tool
(CTT) and its certification lab can state that a product meets an OPC UA
profile. The table maps the client facets and conformance units of
OPC 10000-7 to the implementation and to the test that exercises it, so that a
certification, or a decision whether the package fits a project, starts from
facts. The server and PubSub tables follow the same scheme. The protocol itself (encoding, secure channel, session handshake,
crypto) is [node-opcua](https://github.com/node-opcua/node-opcua); the package
decides which services and options it uses and how it reacts to their
results.

Tests named `integration-*` and the like run in `npm test` against node-opcua
servers in-process; *functional* is the Docker suite `npm run test:functional`
(81 flows against the test server in `test-server/`). They are not tests
against PLCs: servers of other vendors differ, above all in
security, limits and alarms. Test against the servers of the project.

Legend: **yes** implemented and tested · **partly** see the note · **no** not
implemented.

# Client nodes

opcua-endpoint, opcua-client, opcua-item, opcua-event, opcua-method,
opcua-browser, opcua-browse-client.

## Transport, security, session (Core Client Facet)

| Conformance unit / feature | Status | Notes | Test |
|---|---|---|---|
| UA-TCP UA-SC UA-Binary | yes | node-opcua | all integration tests |
| HTTPS, WebSockets (`opc.wss`) | no | not offered by node-opcua's client | |
| Security policies None, Basic256Sha256, Aes128_Sha256_RsaOaep, Aes256_Sha256_RsaPss | yes | Basic256, Basic128Rsa15 for old servers (deprecated) | integration-server-trust |
| ECC policies | no | | |
| Server certificate validation, trust list | yes | unknown server refused, trusted by the user | integration-server-trust |
| CA certificates, chains, revocation lists (CRL) | yes | missing CRL → BadCertificateRevocationUnknown, revoked → BadCertificateRevoked | integration-company-ca |
| Client certificate: self-signed, renewal, CA-signed (CSR) | yes | manual pull: CSR out, signed certificate in | integration-company-ca |
| Global Discovery Server (Part 12 push/pull certificate management) | no | the manual CSR flow covers the result, not the protocol | |
| ApplicationURI of the client equal to its certificate's | yes | | integration-server-trust |
| User tokens Anonymous, UserName, X509 | yes | IssuedToken (JWT/Kerberos) no | functional |
| Session keep-alive, reactivate after a broken connection, recreate after a server restart | yes | subscriptions and monitored items with their filters are recreated | integration-server-restart, opcua-client-resubscribe, integration-subscription-filters |
| TransferSubscriptions | no | subscriptions are recreated instead; values in between are not delivered | |
| Request timeoutHint | yes | operation timeout + 1 s, so the server drops requests the client gave up on | integration-operation-limits |
| Server overload (BadTooBusy, slow answers) | yes | adaptive request limit, per-message deadline | integration-overload, `npm run test:overload` |
| Reverse Connect (Part 6, 7.1.3) | yes | one listener per port, server chosen by ApplicationUri | integration-reverse-connect |
| Client redundancy, server redundancy failover | no | | |

## Discovery

| Conformance unit | Status | Notes | Test |
|---|---|---|---|
| GetEndpoints | yes | `getendpoints` | functional, review-fixes |
| FindServers | yes | `findservers`, also against a LDS | integration-discovery |
| FindServersOnNetwork (LDS-ME) | yes | `findservers` with `msg.onNetwork` | integration-discovery |
| RegisterServer | n/a | a server facet | |

## Attribute services

| Conformance unit | Status | Notes | Test |
|---|---|---|---|
| Read, Write (scalars, arrays, structures) | yes | | integration-datatypes, opcua-client-write |
| Read/Write of other attributes | partly | `readattribute`; writing attributes other than Value no | functional |
| IndexRange | no | | |
| Write status per item | yes | a refused write is an error, the status of every item stays on the message | opcua-client-write |
| OperationLimits (MaxNodesPerRead/Write) | yes | batches are split | integration-operation-limits |

## View services

| Conformance unit | Status | Notes | Test |
|---|---|---|---|
| Browse, BrowseNext | yes | continuation points followed | integration-browse-continuation |
| TranslateBrowsePathsToNodeIds | yes | | functional |
| RegisterNodes, UnregisterNodes | yes | | functional |
| Query | no | rarely implemented by servers | |

## Subscriptions (DataChange Subscriber Client Facet)

| Conformance unit | Status | Notes | Test |
|---|---|---|---|
| CreateSubscription, CreateMonitoredItems, Publish | yes | | integration-subscription-filters |
| Sampling interval, queue size | yes | `msg.interval`, `msg.queueSize` | opcua-client-resubscribe |
| DataChangeFilter: trigger | yes | `msg.trigger` | integration-subscription-filters |
| DataChangeFilter: absolute deadband | yes | `msg.deadband` | integration-subscription-filters |
| DataChangeFilter: percent deadband | yes | needs the EURange of an AnalogItem; a refusal is an error | integration-subscription-filters |
| SetMonitoringMode | yes | `setmonitoringmode` | integration-subscription-filters |
| SetTriggering | yes | `settriggering` | integration-subscription-filters |
| ModifyMonitoredItems, ModifySubscription | no | unsubscribe and subscribe again | |
| Durable subscriptions | no | | |

## Events, alarms and conditions

| Conformance unit | Status | Notes | Test |
|---|---|---|---|
| Event subscription with type filter | yes | opcua-event | integration-alarm-acknowledge, functional |
| Acknowledge, Confirm | yes | | integration-alarm-acknowledge |
| AddComment | yes | | integration-alarm-acknowledge |
| Enable, Disable | yes | | integration-alarm-acknowledge |
| Shelving (TimedShelve, OneShotShelve, Unshelve) | yes | | integration-alarm-acknowledge |
| ConditionRefresh | yes | | integration-alarm-acknowledge |
| ConditionRefresh2, dialogs, branches | no | | |

## Methods

| Conformance unit | Status | Notes | Test |
|---|---|---|---|
| Call | yes | opcua-method, `method` | functional, integration-datatypes |

## Historical access (Part 11)

| Conformance unit | Status | Notes | Test |
|---|---|---|---|
| Read raw | yes | continuation points followed and released | integration-history |
| Read modified | partly | `msg.isReadModified` passed; not tested against a server that keeps modifications | |
| Read processed (aggregates) | yes | standard aggregates by name or AggregateFunction NodeId | integration-history |
| Read at time | yes | `msg.timestamps` | integration-history |
| Read events | yes | `historyevents` | integration-history |
| Insert, replace, update data | yes | `historyupdate`, status per value | integration-history |
| Delete raw, delete at time | yes | `historydelete` | integration-history |
| Update events, delete events, annotations | no | | |

## Node management

| Feature | Status | Notes |
|---|---|---|
| AddNodes, DeleteNodes, AddReferences (client) | no | the embedded server node builds its own address space |

# Server node (opcua-server)

The server is node-opcua's `OPCUAServer`: the services (Read, Write, Browse,
subscriptions, Call, GetEndpoints) and the standard address space (Server
object, ServerStatus, ServerCapabilities) are node-opcua's. The table lists
what the node configures and what a flow can do with it. Tests:
integration-server-security, integration-server-flow, server-flow-bridge,
opcua-server-addmethod, opcua-server-setvalue, and the functional suite (two
embedded servers).

## Transport and security (Core Server Facet)

| Conformance unit / feature | Status | Notes | Test |
|---|---|---|---|
| UA-TCP UA-SC UA-Binary | yes | | functional |
| Security modes None, Sign, SignAndEncrypt, chosen per node | yes | at least one | integration-server-security |
| Policies Basic256Sha256, Aes128_Sha256_RsaOaep, Aes256_Sha256_RsaPss | yes | Basic128Rsa15, Basic256 only when enabled | integration-server-security |
| ECC policies | no | | |
| Client certificate validation, trust list | yes | unknown client refused, trusted in the dialog | integration-server-security |
| CA certificates and revocation lists for clients | yes | same PKI code as the client side | integration-company-ca (client side) |
| Server certificate: self-signed, renewal, CA-signed (CSR) | yes | shared by all server nodes; their ApplicationURI is the certificate's | integration-server-security |
| Global Discovery Server push management | no | | |
| HTTPS, WebSockets | no | | |
| Reverse Connect (server dials the client) | no | | |

## Users and roles (Part 3 role permissions, Part 18)

| Conformance unit / feature | Status | Notes | Test |
|---|---|---|---|
| Anonymous token, switchable off | yes | | integration-server-security |
| UserName token with password | yes | passwords stored as scrypt hash | integration-server-security |
| X509 user token, IssuedToken | no | not offered | integration-server-security |
| Well-known roles Observer, Operator | yes | *read* / *read and write* in the dialog | integration-server-security |
| DefaultRolePermissions of the server namespace | yes | covers nodes added at run time | integration-server-security |
| Anonymous read only / no access | yes | read only is the default of new nodes | integration-server-security |
| Engineer, Supervisor, admin roles; RoleSet management by clients | no | | |
| Per-node role permissions, access restrictions | no | | |
| Auditing (audit events) | no | | |

## Address space and services

| Feature | Status | Notes | Test |
|---|---|---|---|
| Folders, objects, variables of the built-in scalar types | yes | `addFolder`, `addObject`, `addVariable` | functional |
| Arrays (ValueRank 1) | yes | `addVariable` with `msg.arrayType = "Array"` or an array value; clients may write index ranges | integration-server-flow |
| Structures, custom DataTypes and ObjectTypes | no | | |
| Load a nodeset (companion specifications) | no | | |
| Values from the flow (`setValue`) | yes | | opcua-server-setvalue |
| Writes by clients | yes | each accepted write goes to the flow (second output) with user and client | integration-server-flow |
| Methods | yes | answered by the flow (`msg.handler = "flow"`, with timeout), by default outputs or by `msg.func` (opt-in); every call is reported | integration-server-flow, opcua-server-addmethod |
| Subscriptions (DataChange) | yes | node-opcua | functional |
| Events (`raiseEvent`, BaseEventType and subtypes) | yes | | functional |
| Alarms and Conditions | no | | |
| Historical access (historizing, HistoryRead) | no | | |
| NodeManagement services for clients | no | | |
| GetEndpoints, FindServers | yes | node-opcua | functional |
| RegisterServer at a LDS | no | | |
| Diagnostics | partly | `getServerInfo`: sessions, subscriptions, state | functional |

# PubSub nodes (OPC 10000-14)

opcua-pubsub-connection, opcua-publisher, opcua-subscriber. Own
implementation (node-opcua has no PubSub). Tests: uadp-encoder,
uadp-reassembler, json-encoder, pubsub-config, pubsub-roundtrip,
pubsub-late-join, pubsub-redeploy, and the functional suite.

| Conformance unit / feature | Status | Notes |
|---|---|---|
| UADP NetworkMessage: header, GroupHeader, PayloadHeader, timestamps | yes | |
| UADP over UDP multicast | yes | interface selectable |
| UADP and JSON over an MQTT broker | yes | QoS and topic prefix configurable |
| UDP unicast, raw Ethernet, TSN, AMQP | no | |
| DataSetMessage keyframes | yes | |
| KeepAlive messages (cyclic publishing) | yes | |
| Delta frames, event DataSetMessages | no | |
| Field encodings Variant, DataValue, RawData | partly | encoder and decoder know all three; the publisher sends Variant |
| Chunked NetworkMessages | yes | large DataSets are split and reassembled |
| ConfigurationVersion check | yes | a mismatch is an error |
| DataSetReader filter (PublisherId, WriterGroupId, DataSetWriterId) | yes | |
| MessageReceiveTimeout | yes | optional per subscriber: red status "no data" and a warning, cleared by the next message |
| Enable / Disable of writers and readers | yes | `msg.operation` `enable` / `disable` on publisher and subscriber; disabled shows grey, the publisher sends a keyframe first when enabled |
| PubSubState as an object in an address space (Paused, PreOperational, Error states) | no | |
| Discovery messages (DataSetMetaData announcements) | no | |
| Message security (sign, encrypt), Security Key Service | no | the UADP security header is never set |
| PubSub configuration model (PublishSubscribe object, configuration file) | no | configured in the node dialogs |
| OPC UA FX (OPC 10000-80 ff.) | no | builds on PubSub security and a connection manager |
