"use strict";

const { expect } = require("chai");
const sinon = require("sinon");
const { serializeExtensionObject } = require("../lib/opcua-utils");

// We need to mock node-opcua before requiring OpcUaClientManager,
// because it imports node-opcua at the top level.
// We use a proxyquire-like approach: intercept require via Module._cache manipulation
// or simply test the parts that don't require a live connection.

// Since OpcUaClientManager requires node-opcua at module level, we will
// test it by requiring it and testing only the pure helper methods.
// The actual OPC UA connection tests belong in integration tests.

const OpcUaClientManager = require("../lib/opcua-client-manager");

describe("OpcUaClientManager", function () {
  // ─── Constructor ───

  describe("constructor", function () {
    it("should initialize with default config values", function () {
      const mgr = new OpcUaClientManager({
        endpointUrl: "opc.tcp://localhost:4840",
      });
      expect(mgr.config.endpointUrl).to.equal("opc.tcp://localhost:4840");
      expect(mgr.isConnected).to.be.false;
      expect(mgr.client).to.be.null;
      expect(mgr.session).to.be.null;
      expect(mgr.reconnectAttempts).to.equal(0);
      expect(mgr.maxReconnectAttempts).to.equal(10);
      expect(mgr.reconnectDelay).to.equal(5000);
    });

    it("derives a connection strategy node-opcua accepts for any reconnectDelay", function () {
      // node-opcua rejects maxDelay <= initialDelay, which failed every
      // connect at once when reconnectDelay was 1000 ms (the editor minimum).
      for (const reconnectDelay of [1, 500, 1000, 1001, 5000, 60000]) {
        const s = new OpcUaClientManager({
          endpointUrl: "opc.tcp://localhost:4840",
          reconnectDelay,
        })._connectionStrategy();
        expect(s.initialDelay, `reconnectDelay ${reconnectDelay}`).to.be.above(
          0,
        );
        expect(s.maxDelay, `reconnectDelay ${reconnectDelay}`).to.be.above(
          s.initialDelay,
        );
      }
    });

    it("keeps an explicit 0 and parses editor strings for the reconnect settings", function () {
      const make = (maxReconnectAttempts, reconnectDelay) =>
        new OpcUaClientManager({
          endpointUrl: "opc.tcp://localhost:4840",
          maxReconnectAttempts,
          reconnectDelay,
        });
      expect(make(0).maxReconnectAttempts).to.equal(0);
      expect(make("0").maxReconnectAttempts).to.equal(0);
      expect(make("7").maxReconnectAttempts).to.equal(7);
      expect(make("").maxReconnectAttempts).to.equal(10);
      expect(make("abc").maxReconnectAttempts).to.equal(10);
      expect(make(-1).maxReconnectAttempts).to.equal(10);
      expect(make(undefined, "2500").reconnectDelay).to.equal(2500);
      expect(make(undefined, 0).reconnectDelay).to.equal(5000);
    });

    it("should accept custom maxReconnectAttempts and reconnectDelay", function () {
      const mgr = new OpcUaClientManager({
        endpointUrl: "opc.tcp://localhost:4840",
        maxReconnectAttempts: 3,
        reconnectDelay: 1000,
      });
      expect(mgr.maxReconnectAttempts).to.equal(3);
      expect(mgr.reconnectDelay).to.equal(1000);
    });

    it("should be an EventEmitter", function () {
      const mgr = new OpcUaClientManager({
        endpointUrl: "opc.tcp://localhost:4840",
      });
      expect(mgr.on).to.be.a("function");
      expect(mgr.emit).to.be.a("function");
    });

    it("should initialize subscriptions as empty Map", function () {
      const mgr = new OpcUaClientManager({
        endpointUrl: "opc.tcp://localhost:4840",
      });
      expect(mgr.subscriptions).to.be.instanceOf(Map);
      expect(mgr.subscriptions.size).to.equal(0);
    });
  });

  // ─── _createVariant ───

  describe("_createVariant", function () {
    let mgr;

    beforeEach(function () {
      mgr = new OpcUaClientManager({ endpointUrl: "opc.tcp://localhost:4840" });
    });

    it("should create a Boolean variant for boolean value", function () {
      const variant = mgr._createVariant(true);
      // node-opcua Variant stores dataType as numeric enum;
      // DataType.Boolean = 1
      expect(variant).to.have.property("value", true);
      expect(variant.dataType).to.exist;
    });

    it("should create a Boolean variant for false", function () {
      const variant = mgr._createVariant(false);
      expect(variant.value).to.equal(false);
    });

    it("should create an Int32 variant for integer number", function () {
      const variant = mgr._createVariant(42);
      expect(variant.value).to.equal(42);
    });

    it("should create a Double variant for floating-point number", function () {
      const variant = mgr._createVariant(3.14);
      expect(variant.value).to.equal(3.14);
    });

    it("should create a String variant for string value", function () {
      const variant = mgr._createVariant("hello");
      expect(variant.value).to.equal("hello");
    });

    it("should create a DateTime variant for Date value", function () {
      const date = new Date("2024-01-01T00:00:00Z");
      const variant = mgr._createVariant(date);
      expect(variant.value).to.equal(date);
    });

    it("should use explicit datatype when provided", function () {
      const variant = mgr._createVariant(42, "Double");
      expect(variant.value).to.equal(42);
      // With explicit datatype, it should use DataType.Double
    });

    it("should use explicit String datatype", function () {
      const variant = mgr._createVariant("test", "String");
      expect(variant.value).to.equal("test");
    });

    it("should fallback to generic Variant for unknown types", function () {
      const variant = mgr._createVariant({ complex: true });
      expect(variant).to.have.property("value");
    });

    it("should handle explicit Boolean datatype", function () {
      const variant = mgr._createVariant(true, "Boolean");
      expect(variant.value).to.equal(true);
    });

    it("should handle ExtensionObject datatype string (passes through to DataType enum)", function () {
      // When datatype is "ExtensionObject" and value is a real ExtensionObject instance,
      // _createVariant will look up DataType["ExtensionObject"] and create the Variant.
      // node-opcua requires the value to be a proper ExtensionObject, not a plain object.
      // For plain-object writes, the flow goes through _createExtensionObjectVariant instead.
      const { ExtensionObject } = require("node-opcua-extension-object");
      const extObj = new ExtensionObject();
      const variant = mgr._createVariant(extObj, "ExtensionObject");
      expect(variant).to.have.property("value");
      expect(variant).to.have.property("dataType");
    });

    it("should build an Array variant when arrayType is 'Array' (explicit datatype)", function () {
      const { DataType, VariantArrayType } = require("node-opcua");
      const variant = mgr._createVariant([1, 2, 3], "Int32", "Array");
      expect(variant.arrayType).to.equal(VariantArrayType.Array);
      expect(variant.dataType).to.equal(DataType.Int32);
      // node-opcua coerces an Int32 array into a typed Int32Array
      expect(Array.from(variant.value)).to.deep.equal([1, 2, 3]);
    });

    it("should infer the element type for an Array variant in auto mode", function () {
      const { DataType, VariantArrayType } = require("node-opcua");
      const variant = mgr._createVariant([1.5, 2.5], null, "Array");
      expect(variant.arrayType).to.equal(VariantArrayType.Array);
      // 1.5 is non-integer -> Double inferred from the first element
      expect(variant.dataType).to.equal(DataType.Double);
    });

    it("should stay scalar when arrayType is not set", function () {
      const { VariantArrayType } = require("node-opcua");
      const variant = mgr._createVariant(5, "Int32");
      expect(variant.arrayType).to.equal(VariantArrayType.Scalar);
    });
  });

  // ─── _toOpcUaNodeId ───

  describe("_toOpcUaNodeId", function () {
    let mgr;

    beforeEach(function () {
      mgr = new OpcUaClientManager({ endpointUrl: "opc.tcp://localhost:4840" });
    });

    it("should resolve a string nodeId", function () {
      const result = mgr._toOpcUaNodeId("i=84");
      // resolveNodeId returns a NodeId object from node-opcua
      expect(result).to.exist;
      expect(result.toString()).to.include("84");
    });

    it("should resolve a string nodeId with namespace", function () {
      const result = mgr._toOpcUaNodeId("ns=2;s=MyVariable");
      expect(result).to.exist;
    });

    it("should resolve an object nodeId with namespaceIndex and value", function () {
      const result = mgr._toOpcUaNodeId({
        namespaceIndex: 0,
        identifierType: "Numeric",
        value: 84,
      });
      expect(result).to.exist;
      expect(result.toString()).to.include("84");
    });

    it("should pass through an already-resolved nodeId", function () {
      // If nodeId has no namespaceIndex property and is not a string,
      // it should be returned as-is
      const obj = { some: "thing" };
      const result = mgr._toOpcUaNodeId(obj);
      expect(result).to.equal(obj);
    });
  });

  // ─── _ensureConnected ───

  describe("_ensureConnected", function () {
    it("should throw when not connected", function () {
      const mgr = new OpcUaClientManager({
        endpointUrl: "opc.tcp://localhost:4840",
      });
      expect(() => mgr._ensureConnected()).to.throw("Not connected");
    });

    it("should throw when connected but no session", function () {
      const mgr = new OpcUaClientManager({
        endpointUrl: "opc.tcp://localhost:4840",
      });
      mgr.isConnected = true;
      mgr.session = null;
      expect(() => mgr._ensureConnected()).to.throw("Not connected");
    });

    it("should not throw when connected with a session", function () {
      const mgr = new OpcUaClientManager({
        endpointUrl: "opc.tcp://localhost:4840",
      });
      mgr.isConnected = true;
      mgr.session = {};
      expect(() => mgr._ensureConnected()).to.not.throw();
    });

    it("should throw and mark disconnected when session is reconnecting", function () {
      const mgr = new OpcUaClientManager({
        endpointUrl: "opc.tcp://localhost:4840",
      });
      mgr.isConnected = true;
      mgr.session = { isReconnecting: true };
      expect(() => mgr._ensureConnected()).to.throw(
        "Session is no longer valid",
      );
      expect(mgr.isConnected).to.be.false;
    });

    it("should throw and mark disconnected when session has been closed (function)", function () {
      const mgr = new OpcUaClientManager({
        endpointUrl: "opc.tcp://localhost:4840",
      });
      mgr.isConnected = true;
      mgr.session = { hasBeenClosed: () => true };
      expect(() => mgr._ensureConnected()).to.throw(
        "Session is no longer valid",
      );
      expect(mgr.isConnected).to.be.false;
    });

    it("should throw and mark disconnected when session has been closed (property)", function () {
      const mgr = new OpcUaClientManager({
        endpointUrl: "opc.tcp://localhost:4840",
      });
      mgr.isConnected = true;
      mgr.session = { hasBeenClosed: true };
      expect(() => mgr._ensureConnected()).to.throw(
        "Session is no longer valid",
      );
      expect(mgr.isConnected).to.be.false;
    });

    it("should not throw when hasBeenClosed() returns false", function () {
      const mgr = new OpcUaClientManager({
        endpointUrl: "opc.tcp://localhost:4840",
      });
      mgr.isConnected = true;
      mgr.session = { hasBeenClosed: () => false };
      expect(() => mgr._ensureConnected()).to.not.throw();
    });

    // ─── serializeExtensionObject (utility function) ───

    describe("serializeExtensionObject (from opcua-utils)", function () {
      it("should return null for null/undefined", function () {
        expect(serializeExtensionObject(null)).to.be.null;
        expect(serializeExtensionObject(undefined)).to.be.null;
      });

      it("should return primitives as-is", function () {
        expect(serializeExtensionObject(42)).to.equal(42);
        expect(serializeExtensionObject("hello")).to.equal("hello");
        expect(serializeExtensionObject(true)).to.equal(true);
      });

      it("should convert Date to ISO string", function () {
        const date = new Date("2024-06-15T12:00:00Z");
        expect(serializeExtensionObject(date)).to.equal(
          "2024-06-15T12:00:00.000Z",
        );
      });

      it("should convert Buffer to base64 string", function () {
        const buf = Buffer.from("hello");
        expect(serializeExtensionObject(buf)).to.equal(buf.toString("base64"));
      });

      it("should serialize a typed ExtensionObject with schema", function () {
        const extObj = {
          schema: {
            name: "SensorReading",
            fields: [
              { name: "temperature" },
              { name: "humidity" },
              { name: "timestamp" },
            ],
          },
          temperature: 22.5,
          humidity: 65,
          timestamp: new Date("2024-01-01T00:00:00Z"),
        };

        const result = serializeExtensionObject(extObj);
        expect(result).to.have.property("_typeName", "SensorReading");
        expect(result).to.have.property("temperature", 22.5);
        expect(result).to.have.property("humidity", 65);
        expect(result).to.have.property(
          "timestamp",
          "2024-01-01T00:00:00.000Z",
        );
        expect(result).to.not.have.property("schema");
      });

      it("should handle nested ExtensionObjects", function () {
        const extObj = {
          schema: {
            name: "Outer",
            fields: [{ name: "inner" }, { name: "label" }],
          },
          inner: {
            schema: { name: "Inner", fields: [{ name: "value" }] },
            value: 99,
          },
          label: "test",
        };

        const result = serializeExtensionObject(extObj);
        expect(result).to.have.property("_typeName", "Outer");
        expect(result).to.have.property("label", "test");
        expect(result.inner).to.have.property("_typeName", "Inner");
        expect(result.inner).to.have.property("value", 99);
      });

      it("should handle arrays inside ExtensionObjects", function () {
        const extObj = {
          schema: { name: "ArrayHolder", fields: [{ name: "items" }] },
          items: [1, 2, 3],
        };

        const result = serializeExtensionObject(extObj);
        expect(result.items).to.deep.equal([1, 2, 3]);
      });

      it("should handle an OpaqueStructure-like object", function () {
        // Simulate an OpaqueStructure by mimicking its constructor name
        function OpaqueStructure() {
          this.nodeId = { toString: () => "ns=2;i=5001" };
          this.body = Buffer.from([0x01, 0x02, 0x03]);
        }
        const opaque = new OpaqueStructure();

        const result = serializeExtensionObject(opaque);
        expect(result).to.have.property("_opaque", true);
        expect(result).to.have.property("_typeName", "ns=2;i=5001");
        expect(result).to.have.property("_raw");
        // _raw should be base64 of [0x01, 0x02, 0x03]
        expect(Buffer.from(result._raw, "base64")).to.deep.equal(
          Buffer.from([0x01, 0x02, 0x03]),
        );
      });

      it("should skip functions and internal properties", function () {
        const extObj = {
          schema: { name: "WithFuncs", fields: [{ name: "val" }] },
          val: 42,
          _internal: "hidden",
          someMethod: function () {
            return 1;
          },
        };

        const result = serializeExtensionObject(extObj);
        expect(result).to.have.property("val", 42);
        expect(result).to.not.have.property("_internal");
        expect(result).to.not.have.property("someMethod");
      });

      it("should handle null fields gracefully", function () {
        const extObj = {
          schema: {
            name: "NullFields",
            fields: [{ name: "a" }, { name: "b" }],
          },
          a: null,
          b: undefined,
        };

        const result = serializeExtensionObject(extObj);
        expect(result).to.have.property("a", null);
        expect(result).to.have.property("b", null);
      });

      it("should recursively serialize arrays of ExtensionObjects", function () {
        const arr = [
          {
            schema: { name: "Item", fields: [{ name: "id" }] },
            id: 1,
          },
          {
            schema: { name: "Item", fields: [{ name: "id" }] },
            id: 2,
          },
        ];

        const result = serializeExtensionObject(arr);
        expect(result).to.be.an("array").with.lengthOf(2);
        expect(result[0]).to.have.property("_typeName", "Item");
        expect(result[0]).to.have.property("id", 1);
        expect(result[1]).to.have.property("id", 2);
      });
    });
  });

  // ─── _serializeValue ───

  describe("_serializeValue", function () {
    let mgr;

    beforeEach(function () {
      mgr = new OpcUaClientManager({ endpointUrl: "opc.tcp://localhost:4840" });
    });

    it("should return null for null input", function () {
      expect(mgr._serializeValue(null)).to.be.null;
    });

    it("should return undefined for undefined input", function () {
      expect(mgr._serializeValue(undefined)).to.be.undefined;
    });

    it("should pass through primitive values unchanged", function () {
      // Primitives are not objects, so they skip the schema/OpaqueStructure checks
      expect(mgr._serializeValue(42)).to.equal(42);
      expect(mgr._serializeValue("hello")).to.equal("hello");
      expect(mgr._serializeValue(true)).to.equal(true);
      expect(mgr._serializeValue(3.14)).to.equal(3.14);
    });

    it("should pass through plain objects without schema", function () {
      // Plain objects without a .schema property are returned as-is
      const obj = { a: 1, b: "test" };
      const result = mgr._serializeValue(obj);
      expect(result).to.deep.equal(obj);
    });

    it("should serialize an object with a schema (typed ExtensionObject)", function () {
      const fakeExtObj = {
        schema: {
          name: "MyStruct",
          fields: [{ name: "temperature" }, { name: "unit" }],
        },
        temperature: 25.5,
        unit: "Celsius",
      };
      const result = mgr._serializeValue(fakeExtObj);
      expect(result).to.have.property("_typeName", "MyStruct");
      expect(result).to.have.property("temperature", 25.5);
      expect(result).to.have.property("unit", "Celsius");
      expect(result).to.not.have.property("schema");
    });

    it("should serialize an array of ExtensionObjects", function () {
      const fakeExtObjs = [
        {
          schema: { name: "Point", fields: [{ name: "x" }, { name: "y" }] },
          x: 1.0,
          y: 2.0,
        },
        {
          schema: { name: "Point", fields: [{ name: "x" }, { name: "y" }] },
          x: 3.0,
          y: 4.0,
        },
      ];
      // The first element has .schema so the array branch triggers
      const result = mgr._serializeValue(fakeExtObjs);
      expect(result).to.be.an("array").with.lengthOf(2);
      expect(result[0]).to.have.property("_typeName", "Point");
      expect(result[0]).to.have.property("x", 1.0);
      expect(result[1]).to.have.property("y", 4.0);
    });

    it("should pass through a plain array of primitives", function () {
      // Array of primitives: first element has no .schema, not an OpaqueStructure
      const arr = [1, 2, 3];
      const result = mgr._serializeValue(arr);
      expect(result).to.deep.equal([1, 2, 3]);
    });
  });

  // ─── constructExtensionObject ───

  describe("constructExtensionObject", function () {
    let mgr;

    beforeEach(function () {
      mgr = new OpcUaClientManager({ endpointUrl: "opc.tcp://localhost:4840" });
    });

    it("should throw when not connected", async function () {
      try {
        await mgr.constructExtensionObject("ns=2;i=3003", { field1: 42 });
        expect.fail("Should have thrown");
      } catch (err) {
        expect(err.message).to.equal("Not connected");
      }
    });

    it("should call session.constructExtensionObject when connected", async function () {
      const fakeExtObj = { schema: { name: "TestType" }, field1: 42 };
      mgr.isConnected = true;
      mgr.session = {
        constructExtensionObject: sinon.stub().resolves(fakeExtObj),
      };

      const result = await mgr.constructExtensionObject("ns=2;i=3003", {
        field1: 42,
      });
      expect(result).to.equal(fakeExtObj);
      expect(mgr.session.constructExtensionObject.calledOnce).to.be.true;
      // Verify the first argument is a NodeId-like object
      const callArgs = mgr.session.constructExtensionObject.firstCall.args;
      expect(callArgs[1]).to.deep.equal({ field1: 42 });
    });

    it("should wrap session errors with a descriptive message", async function () {
      mgr.isConnected = true;
      mgr.session = {
        constructExtensionObject: sinon
          .stub()
          .rejects(new Error("DataType not found")),
      };

      try {
        await mgr.constructExtensionObject("ns=2;i=9999", {});
        expect.fail("Should have thrown");
      } catch (err) {
        expect(err.message).to.include("Failed to construct ExtensionObject");
        expect(err.message).to.include("DataType not found");
      }
    });
  });

  // ─── _createExtensionObjectVariant ───

  describe("_createExtensionObjectVariant", function () {
    let mgr;

    beforeEach(function () {
      mgr = new OpcUaClientManager({ endpointUrl: "opc.tcp://localhost:4840" });
      mgr.isConnected = true;
    });

    it("should return a Variant with DataType.ExtensionObject", async function () {
      // Use a real ExtensionObject instance so node-opcua's Variant constructor accepts it
      const { ExtensionObject } = require("node-opcua-extension-object");
      const fakeExtObj = new ExtensionObject();
      fakeExtObj.temp = 20;
      mgr.session = {
        constructExtensionObject: sinon.stub().resolves(fakeExtObj),
      };

      const variant = await mgr._createExtensionObjectVariant(
        { temp: 20 },
        "ns=2;i=3003",
      );
      expect(variant).to.have.property("value", fakeExtObj);
      // DataType.ExtensionObject has numeric value 22
      expect(variant).to.have.property("dataType");
    });
  });

  // ─── _withTimeout ───

  describe("_withTimeout", function () {
    let mgr;

    beforeEach(function () {
      mgr = new OpcUaClientManager({ endpointUrl: "opc.tcp://localhost:4840" });
    });

    it("should resolve when the operation completes before timeout", async function () {
      const result = await mgr._withTimeout(
        Promise.resolve("ok"),
        1000,
        "test",
      );
      expect(result).to.equal("ok");
    });

    it("should reject with timeout error when operation hangs", async function () {
      mgr.isConnected = true;
      const neverResolves = new Promise(() => {}); // hangs forever
      try {
        await mgr._withTimeout(neverResolves, 50, "testOp");
        throw new Error("should not reach here");
      } catch (err) {
        expect(err.message).to.include(
          "Operation timed out after 50ms: testOp",
        );
        expect(mgr.isConnected).to.be.false;
      }
    });

    it("should propagate the original rejection if operation fails before timeout", async function () {
      try {
        await mgr._withTimeout(
          Promise.reject(new Error("original error")),
          1000,
          "test",
        );
        throw new Error("should not reach here");
      } catch (err) {
        expect(err.message).to.equal("original error");
      }
    });

    it("should pass through when timeout is 0 or negative", async function () {
      const result = await mgr._withTimeout(Promise.resolve("ok"), 0, "test");
      expect(result).to.equal("ok");
    });
  });

  // ─── read (fallback for non-Variable nodes) ───

  describe("read", function () {
    let mgr;

    beforeEach(function () {
      mgr = new OpcUaClientManager({ endpointUrl: "opc.tcp://localhost:4840" });
      mgr.isConnected = true;
    });

    it("should return value for a Variable node", async function () {
      mgr.session = {
        read: sinon.stub().resolves({
          value: { value: 42, dataType: 6 },
          statusCode: {
            value: 0,
            name: "Good",
            toString: () => "Good (0x00000000)",
          },
          sourceTimestamp: new Date(),
          serverTimestamp: new Date(),
        }),
      };

      const result = await mgr.read("ns=2;s=MyVar");
      expect(result.value).to.equal(42);
      expect(result.statusCode).to.equal("Good (0x00000000)");
    });

    it("should fall back to attribute read for Object nodes (BadAttributeIdInvalid)", async function () {
      const browseNameResult = {
        value: { value: { name: "MyObject" }, dataType: 0 },
        statusCode: { value: 0, toString: () => "Good" },
        sourceTimestamp: new Date(),
        serverTimestamp: new Date(),
      };
      const displayNameResult = {
        value: { value: { text: "My Object" }, dataType: 0 },
        statusCode: { value: 0, toString: () => "Good" },
        sourceTimestamp: new Date(),
        serverTimestamp: new Date(),
      };
      const descriptionResult = {
        value: { value: { text: "An OPC UA object" }, dataType: 0 },
        statusCode: { value: 0, toString: () => "Good" },
        sourceTimestamp: new Date(),
        serverTimestamp: new Date(),
      };
      const nodeClassResult = {
        value: { value: 1 },
        statusCode: { value: 0, toString: () => "Good" },
        sourceTimestamp: new Date(),
        serverTimestamp: new Date(),
      };

      mgr.session = {
        read: sinon.stub(),
      };

      // First call: Value attribute read returns BadAttributeIdInvalid
      mgr.session.read.onFirstCall().resolves({
        value: { value: null },
        statusCode: {
          value: 0x80350000,
          name: "BadAttributeIdInvalid",
          toString: () => "BadAttributeIdInvalid (0x80350000)",
        },
        sourceTimestamp: null,
        serverTimestamp: null,
      });

      // Second call: fallback multi-attribute read
      mgr.session.read
        .onSecondCall()
        .resolves([
          nodeClassResult,
          browseNameResult,
          displayNameResult,
          descriptionResult,
        ]);

      const result = await mgr.read("ns=2;s=MyObjectNode");
      expect(result.statusCode).to.equal("Good (0x00000000)");
      expect(result.dataType).to.equal("Object");
      expect(result.value).to.have.property("nodeClass", 1);
      expect(result.value).to.have.property("browseName", "MyObject");
      expect(result.value).to.have.property("displayName", "My Object");
      expect(result.value).to.have.property("description", "An OPC UA object");
    });

    it("should reject with timeout error when session.read hangs", async function () {
      mgr.operationTimeout = 50; // 50ms for test speed
      mgr.session = {
        read: sinon.stub().returns(new Promise(() => {})), // never resolves
      };

      try {
        await mgr.read("ns=2;s=HangingNode");
        throw new Error("should not reach here");
      } catch (err) {
        expect(err.message).to.include("timed out");
        expect(mgr.isConnected).to.be.false;
      }
    });

    it("should propagate other bad status codes without fallback", async function () {
      mgr.session = {
        read: sinon.stub().resolves({
          value: { value: null, dataType: undefined },
          statusCode: {
            value: 0x80010000,
            name: "BadUnexpectedError",
            toString: () => "BadUnexpectedError (0x80010000)",
          },
          sourceTimestamp: null,
          serverTimestamp: null,
        }),
      };

      const result = await mgr.read("ns=2;s=SomeNode");
      // Should NOT fall back — just return the bad result
      expect(result.statusCode).to.equal("BadUnexpectedError (0x80010000)");
      expect(result.value).to.be.null;
      // session.read should only be called once (no fallback)
      expect(mgr.session.read.calledOnce).to.be.true;
    });

    it("should serialize an ExtensionObject value to plain JSON", async function () {
      // A read whose value is a typed ExtensionObject (DataType 22) must be
      // flattened to a plain JSON object via _serializeValue.
      const extObj = {
        schema: {
          name: "SensorReading",
          fields: [{ name: "temperature" }, { name: "unit" }],
        },
        temperature: 25.5,
        unit: "Celsius",
      };
      mgr.session = {
        read: sinon.stub().resolves({
          value: { value: extObj, dataType: 22 /* ExtensionObject */ },
          statusCode: {
            value: 0,
            name: "Good",
            toString: () => "Good (0x00000000)",
          },
          sourceTimestamp: new Date(),
          serverTimestamp: new Date(),
        }),
      };

      const result = await mgr.read("ns=2;s=MyStruct");
      expect(result.dataType).to.equal("ExtensionObject");
      expect(result.value).to.have.property("_typeName", "SensorReading");
      expect(result.value).to.have.property("temperature", 25.5);
      expect(result.value).to.have.property("unit", "Celsius");
      expect(result.value).to.not.have.property("schema");
    });
  });

  // ─── readMultiple (fallback for non-Variable nodes) ───

  describe("readMultiple", function () {
    let mgr;

    beforeEach(function () {
      mgr = new OpcUaClientManager({ endpointUrl: "opc.tcp://localhost:4840" });
      mgr.isConnected = true;
    });

    it("should fall back per-item for Object nodes in a batch", async function () {
      mgr.session = {
        read: sinon.stub(),
      };
      // The call sequence below is about the batch read and its fallback;
      // the server publishes no operation limits here.
      mgr._getOperationLimits = sinon.stub().resolves({});

      // First call: batch read returns mixed results
      mgr.session.read.onFirstCall().resolves([
        // Item 0: Variable — good
        {
          value: { value: 99, dataType: 6 },
          statusCode: {
            value: 0,
            name: "Good",
            toString: () => "Good (0x00000000)",
          },
          sourceTimestamp: new Date(),
          serverTimestamp: new Date(),
        },
        // Item 1: Object — BadAttributeIdInvalid
        {
          value: { value: null },
          statusCode: {
            value: 0x80350000,
            name: "BadAttributeIdInvalid",
            toString: () => "BadAttributeIdInvalid (0x80350000)",
          },
          sourceTimestamp: null,
          serverTimestamp: null,
        },
      ]);

      // Second call: fallback attribute read for item 1
      mgr.session.read.onSecondCall().resolves([
        {
          value: { value: 1 },
          statusCode: { value: 0, toString: () => "Good" },
          sourceTimestamp: new Date(),
          serverTimestamp: new Date(),
        },
        {
          value: { value: { name: "Obj" } },
          statusCode: { value: 0, toString: () => "Good" },
          sourceTimestamp: new Date(),
          serverTimestamp: new Date(),
        },
        {
          value: { value: { text: "Object Node" } },
          statusCode: { value: 0, toString: () => "Good" },
          sourceTimestamp: new Date(),
          serverTimestamp: new Date(),
        },
        {
          value: { value: { text: null } },
          statusCode: { value: 0, toString: () => "Good" },
          sourceTimestamp: new Date(),
          serverTimestamp: new Date(),
        },
      ]);

      const results = await mgr.readMultiple(["ns=2;s=Var1", "ns=2;s=ObjNode"]);
      expect(results).to.have.lengthOf(2);

      // Variable item should be normal
      expect(results[0].value).to.equal(99);
      expect(results[0].statusCode).to.equal("Good (0x00000000)");

      // Object item should have fallen back
      expect(results[1].dataType).to.equal("Object");
      expect(results[1].value).to.have.property("browseName", "Obj");
      expect(results[1].value).to.have.property("displayName", "Object Node");
    });

    it("should serialize ExtensionObject values in a batch to plain JSON", async function () {
      const extObj = {
        schema: { name: "Point", fields: [{ name: "x" }, { name: "y" }] },
        x: 1.5,
        y: 2.5,
      };
      mgr.session = {
        read: sinon.stub().resolves([
          {
            value: { value: 7, dataType: 6 /* Int32-ish */ },
            statusCode: {
              value: 0,
              name: "Good",
              toString: () => "Good (0x00000000)",
            },
            sourceTimestamp: new Date(),
            serverTimestamp: new Date(),
          },
          {
            value: { value: extObj, dataType: 22 /* ExtensionObject */ },
            statusCode: {
              value: 0,
              name: "Good",
              toString: () => "Good (0x00000000)",
            },
            sourceTimestamp: new Date(),
            serverTimestamp: new Date(),
          },
        ]),
      };

      const results = await mgr.readMultiple([
        "ns=2;s=Scalar",
        "ns=2;s=Struct",
      ]);
      expect(results).to.have.lengthOf(2);
      expect(results[0].value).to.equal(7);
      expect(results[1].dataType).to.equal("ExtensionObject");
      expect(results[1].value).to.have.property("_typeName", "Point");
      expect(results[1].value).to.have.property("x", 1.5);
      expect(results[1].value).to.have.property("y", 2.5);
      expect(results[1].value).to.not.have.property("schema");
    });
  });

  // ─── scheduleReconnect ───

  describe("scheduleReconnect", function () {
    let mgr;
    let clock;

    beforeEach(function () {
      mgr = new OpcUaClientManager({
        endpointUrl: "opc.tcp://localhost:4840",
        maxReconnectAttempts: 3,
        reconnectDelay: 100,
      });
      clock = sinon.useFakeTimers();
    });

    afterEach(function () {
      clock.restore();
      if (mgr.reconnectTimer) {
        clearTimeout(mgr.reconnectTimer);
        mgr.reconnectTimer = null;
      }
    });

    it("should increment reconnectAttempts", function () {
      mgr.scheduleReconnect();
      expect(mgr.reconnectAttempts).to.equal(1);
      expect(mgr.reconnectTimer).to.not.be.null;
    });

    it("keeps scheduling past maxReconnectAttempts (never gives up)", function () {
      // It used to stop here, and a subscribe-only flow stayed disconnected
      // for good once the server came back.
      mgr.reconnectAttempts = 3;
      mgr.scheduleReconnect();
      expect(mgr.reconnectTimer).to.not.be.null;
      expect(mgr.reconnectAttempts).to.equal(4);
    });

    it("backs off exponentially from reconnectDelay up to one minute", function () {
      const delays = [1, 2, 3, 4, 10, 100].map((n) =>
        mgr._backgroundReconnectDelay(n),
      );
      expect(delays).to.deep.equal([100, 200, 400, 800, 51200, 60000]);
    });

    it("keeps retrying a server that stays down until it is back", async function () {
      const connect = sinon.stub(mgr, "connect").callsFake(async () => {
        mgr.reconnectTimer = null;
        if (connect.callCount < 20) mgr.scheduleReconnect();
      });
      mgr.scheduleReconnect();
      await clock.tickAsync(30 * 60 * 1000);
      expect(connect.callCount).to.equal(20);
    });

    it("stops the chain when the manager is disconnected (redeploy)", async function () {
      const connect = sinon.stub(mgr, "connect").resolves();
      mgr.scheduleReconnect();
      await mgr.disconnect();
      await clock.tickAsync(10 * 60 * 1000);
      expect(connect.called).to.be.false;
      expect(mgr.reconnectTimer).to.be.null;
    });

    it("should not schedule if a timer is already pending", function () {
      mgr.scheduleReconnect();
      const firstTimer = mgr.reconnectTimer;
      mgr.scheduleReconnect();
      expect(mgr.reconnectTimer).to.equal(firstTimer);
      expect(mgr.reconnectAttempts).to.equal(1);
    });

    it("restarts the back-off from reconnectDelay after a reset", function () {
      mgr.reconnectAttempts = 5;
      mgr.reconnectAttempts = 0; // what a successful connect does
      mgr.scheduleReconnect();
      expect(mgr.reconnectAttempts).to.equal(1);
      expect(mgr._backgroundReconnectDelay(mgr.reconnectAttempts)).to.equal(
        100,
      );
    });
  });

  // ─── browse (continuation point handling, issue #14) ───

  describe("browse", function () {
    let mgr;

    const goodStatus = { isNotGood: () => false, toString: () => "Good" };

    function makeRef(name) {
      return {
        browseName: { name },
        nodeId: { toString: () => `ns=3;s=${name}` },
        nodeClass: "Object",
        isForward: true,
      };
    }

    beforeEach(function () {
      mgr = new OpcUaClientManager({ endpointUrl: "opc.tcp://localhost:4840" });
      mgr.isConnected = true;
    });

    it("should return all references when there is no continuation point", async function () {
      const refs = [makeRef("A"), makeRef("B")];
      mgr.session = {
        browse: sinon.stub().resolves({
          statusCode: goodStatus,
          references: refs,
          continuationPoint: null,
        }),
        browseNext: sinon.stub(),
      };

      const result = await mgr.browse("ns=3;s=DataBlocksGlobal");
      expect(result).to.have.length(2);
      expect(mgr.session.browseNext.called).to.be.false;
    });

    it("should follow continuation points until the server is exhausted", async function () {
      // Simulate an S7-1500 that caps each browse response at 100 references
      const firstBatch = Array.from({ length: 100 }, (_, i) =>
        makeRef(`DB_${i}`),
      );
      const secondBatch = Array.from({ length: 100 }, (_, i) =>
        makeRef(`DB_${100 + i}`),
      );
      const thirdBatch = Array.from({ length: 42 }, (_, i) =>
        makeRef(`DB_${200 + i}`),
      );
      const cp1 = Buffer.from("cp1");
      const cp2 = Buffer.from("cp2");

      mgr.session = {
        browse: sinon.stub().resolves({
          statusCode: goodStatus,
          references: firstBatch,
          continuationPoint: cp1,
        }),
        browseNext: sinon.stub(),
      };
      mgr.session.browseNext
        .onFirstCall()
        .resolves({ references: secondBatch, continuationPoint: cp2 })
        .onSecondCall()
        .resolves({ references: thirdBatch, continuationPoint: null });

      const result = await mgr.browse("ns=3;s=DataBlocksGlobal");

      expect(result).to.have.length(242);
      expect(result[0].browseName.name).to.equal("DB_0");
      expect(result[100].browseName.name).to.equal("DB_100");
      expect(result[241].browseName.name).to.equal("DB_241");
      expect(mgr.session.browseNext.callCount).to.equal(2);
      // Continuation points must be kept alive (released only when exhausted)
      expect(mgr.session.browseNext.firstCall.args).to.deep.equal([cp1, false]);
      expect(mgr.session.browseNext.secondCall.args).to.deep.equal([
        cp2,
        false,
      ]);
    });

    it("should handle browseNext results with missing references array", async function () {
      mgr.session = {
        browse: sinon.stub().resolves({
          statusCode: goodStatus,
          references: [makeRef("A")],
          continuationPoint: Buffer.from("cp"),
        }),
        browseNext: sinon
          .stub()
          .resolves({ references: null, continuationPoint: null }),
      };

      const result = await mgr.browse("i=85");
      expect(result).to.have.length(1);
    });

    it("should terminate even if a misbehaving server keeps returning a continuation point", async function () {
      const cp = Buffer.from("stuck");
      mgr.session = {
        browse: sinon.stub().resolves({
          statusCode: goodStatus,
          references: [],
          continuationPoint: cp,
        }),
        browseNext: sinon
          .stub()
          .resolves({ references: [], continuationPoint: cp }),
      };

      const result = await mgr.browse("i=85");
      expect(result).to.be.an("array");
      expect(mgr.session.browseNext.callCount).to.equal(1000);
    });

    it("should throw with the status code when the browse result is bad", async function () {
      mgr.session = {
        browse: sinon.stub().resolves({
          statusCode: {
            isNotGood: () => true,
            toString: () => "BadNodeIdUnknown (0x80340000)",
          },
          references: [],
          continuationPoint: null,
        }),
        browseNext: sinon.stub(),
      };

      try {
        await mgr.browse("ns=9;s=DoesNotExist");
        throw new Error("should not reach here");
      } catch (err) {
        expect(err.message).to.include("BadNodeIdUnknown");
      }
      expect(mgr.session.browseNext.called).to.be.false;
    });

    it("should wrap transport errors as Browse error", async function () {
      mgr.session = {
        browse: sinon.stub().rejects(new Error("socket closed")),
      };

      try {
        await mgr.browse("i=85");
        throw new Error("should not reach here");
      } catch (err) {
        expect(err.message).to.include("Browse error");
        expect(err.message).to.include("socket closed");
      }
    });
  });

  // ─── registerNodes ───

  describe("registerNodes", function () {
    function connectedManager(session) {
      const mgr = new OpcUaClientManager({
        endpointUrl: "opc.tcp://localhost:4840",
      });
      mgr.isConnected = true;
      mgr.session = session;
      return mgr;
    }

    it("returns the NodeIds node-opcua resolves with", async function () {
      const { coerceNodeId } = require("node-opcua");
      const session = {
        registerNodes: sinon
          .stub()
          .resolves([coerceNodeId("ns=1;i=1"), coerceNodeId("ns=1;i=2")]),
      };
      const mgr = connectedManager(session);
      const ids = await mgr.registerNodes([
        { namespaceIndex: 1, identifierType: "s", identifier: "A" },
        { namespaceIndex: 1, identifierType: "s", identifier: "B" },
      ]);
      expect(ids).to.deep.equal(["ns=1;i=1", "ns=1;i=2"]);
      expect(session.registerNodes.calledOnce).to.be.true;
    });

    it("still accepts a response object with registeredNodeIds", async function () {
      const { coerceNodeId } = require("node-opcua");
      const session = {
        registerNodes: sinon
          .stub()
          .resolves({ registeredNodeIds: [coerceNodeId("ns=2;i=7")] }),
      };
      const mgr = connectedManager(session);
      const ids = await mgr.registerNodes([
        { namespaceIndex: 2, identifierType: "s", identifier: "C" },
      ]);
      expect(ids).to.deep.equal(["ns=2;i=7"]);
    });
  });
});
