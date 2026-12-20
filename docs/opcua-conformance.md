# OPC UA coverage of the client nodes

Which parts of the OPC UA specification (IEC 62541, OPC 10000) the client
nodes of this package implement, and which they do not.

**This is not a certification.** Only the OPC Foundation's Compliance Test Tool
(CTT) and its certification lab can state that a product meets an OPC UA
profile. The table maps the client facets and conformance units of
OPC 10000-7 to the implementation and to the test that exercises it, so that a
certification, or a decision whether the package fits a project, starts from
facts. The protocol itself (encoding, secure channel, session handshake,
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

## Node management, PubSub

| Feature | Status | Notes |
|---|---|---|
| AddNodes, DeleteNodes, AddReferences (client) | no | the embedded server node builds its own address space |
| PubSub (Part 14) | partly | UADP over UDP multicast and MQTT, JSON over MQTT; separate nodes, not a client facet. See README |
