/*
 * Shared editor helpers for node-red-contrib-opcua-suite.
 *
 * Loaded by every edit dialog of the package. Defines window.OpcUaEditor
 * once; later loads are no-ops.
 */
(function () {
  "use strict";
  if (window.OpcUaEditor) return;

  var E = {};

  // --- Constants -----------------------------------------------------------

  // Field types the PubSub encoders (UADP and JSON) can carry.
  E.PUBSUB_DATA_TYPES = [
    "Boolean",
    "SByte",
    "Byte",
    "Int16",
    "UInt16",
    "Int32",
    "UInt32",
    "Int64",
    "UInt64",
    "Float",
    "Double",
    "String",
    "DateTime",
    "Guid",
    "ByteString",
    "StatusCode",
  ];

  // Standard event types offered as suggestions in the event node.
  E.EVENT_TYPES = [
    "BaseEventType",
    "SystemEventType",
    "DeviceFailureEventType",
    "AuditEventType",
    "ProgressEventType",
    "TransitionEventType",
    "ConditionType",
    "AcknowledgeableConditionType",
    "AlarmConditionType",
    "LimitAlarmType",
    "ExclusiveLimitAlarmType",
    "NonExclusiveLimitAlarmType",
    "OffNormalAlarmType",
    "DiscreteAlarmType",
    "TripAlarmType",
    "SystemOffNormalAlarmType",
  ];

  // --- Small helpers -------------------------------------------------------

  /**
   * Wires up every .opcua-section below root as a collapsible section.
   * A section with the class opcua-static stays open and has no toggle.
   */
  E.sections = function (root) {
    $(root)
      .find(".opcua-section:not(.opcua-static)")
      .each(function () {
        var $sec = $(this);
        var $head = $sec.children(".opcua-section-header");
        var $chev = $head.find(".opcua-chevron");
        function sync() {
          var collapsed = $sec.hasClass("opcua-collapsed");
          $chev
            .toggleClass("fa-chevron-right", collapsed)
            .toggleClass("fa-chevron-down", !collapsed);
        }
        $head.off("click.opcua").on("click.opcua", function () {
          $sec.toggleClass("opcua-collapsed");
          sync();
        });
        sync();
      });
  };

  /** Opens a section, e.g. when it holds a value that is not the default. */
  E.expand = function (selector) {
    var $sec = $(selector);
    $sec.removeClass("opcua-collapsed");
    $sec
      .children(".opcua-section-header")
      .find(".opcua-chevron")
      .removeClass("fa-chevron-right")
      .addClass("fa-chevron-down");
  };

  /**
   * Selects `value` in a <select>. A stored value the option list does not
   * know gets its own option, so opening and saving a dialog never drops it.
   */
  E.keepValue = function (selector, value) {
    var $sel = $(selector);
    if (value === undefined || value === null) return;
    var v = String(value);
    var known = $sel.find("option").filter(function () {
      return this.value === v;
    }).length;
    if (!known) {
      $("<option>")
        .val(v)
        .text(v + " (not in list)")
        .appendTo($sel);
    }
    $sel.val(v);
  };

  /** POSTs JSON to an admin route relative to the editor; returns a promise. */
  E.post = function (path, body) {
    return new Promise(function (resolve, reject) {
      $.ajax({
        url: path,
        type: "POST",
        contentType: "application/json",
        data: JSON.stringify(body || {}),
        success: resolve,
        error: function (xhr) {
          var msg =
            (xhr.responseJSON && xhr.responseJSON.error) ||
            xhr.statusText ||
            "Request failed";
          if (xhr.status === 404 && /Deploy first/i.test(msg)) {
            msg =
              "The endpoint is not deployed yet. Deploy the flow, then try again.";
          }
          reject(new Error(msg));
        },
      });
    });
  };

  /**
   * Lets the user choose a file; resolves { name, data } with data the
   * file's bytes in base64 (PEM and DER alike), or never when cancelled.
   */
  E.pickFile = function (accept) {
    return new Promise(function (resolve, reject) {
      var $input = $('<input type="file" style="display:none">')
        .attr("accept", accept || "")
        .appendTo(document.body);
      $input.on("change", function () {
        var file = this.files && this.files[0];
        $input.remove();
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () {
          var bytes = new Uint8Array(reader.result);
          var binary = "";
          for (var i = 0; i < bytes.length; i++) {
            binary += String.fromCharCode(bytes[i]);
          }
          resolve({ name: file.name, data: btoa(binary) });
        };
        reader.onerror = function () {
          reject(new Error("Cannot read " + file.name));
        };
        reader.readAsArrayBuffer(file);
      });
      $input.trigger("click");
    });
  };

  /** Saves `text` as a file named `name` in the browser's downloads. */
  E.download = function (name, text) {
    var url = URL.createObjectURL(
      new Blob([text], { type: "application/x-pem-file" }),
    );
    var $a = $("<a>")
      .attr({ href: url, download: name })
      .appendTo(document.body);
    $a[0].click();
    $a.remove();
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 1000);
  };

  // --- PKI panel (endpoint and server dialogs) ------------------------------

  /**
   * Builds the certificate management of a PKI into `container`: the
   * certificates of the other side (trust / remove trust), certificate
   * authorities with their revocation lists, and the own certificate
   * (download, renew, CSR, install). The routes are those of
   * lib/pki-routes.js under opts.base.
   *
   * opts: prefix (element ids), base ("opcua-endpoint"), peer ("server" or
   * "client"), self ("client" or "server"), peersPath, ownPath, and the
   * hint texts peerHint, caHint, ownHint.
   * Returns { load(), reloadPeers() }; load() fetches everything once.
   */
  E.pkiPanel = function (container, opts) {
    var id = function (name) {
      return opts.prefix + "-" + name;
    };
    var peersId = id(opts.peer + "certs");
    var Self = opts.self.charAt(0).toUpperCase() + opts.self.slice(1);
    var Peer = opts.peer.charAt(0).toUpperCase() + opts.peer.slice(1);
    var route = function (path) {
      return opts.base + path;
    };
    var button = function (name, html, title) {
      return $(
        '<button type="button" class="red-ui-button red-ui-button-small">',
      )
        .attr("id", id(name))
        .attr("title", title || null)
        .html(html);
    };
    var toolbar = function (label, buttons) {
      var $bar = $('<div class="opcua-toolbar">');
      $('<span class="cert-label">').text(label).appendTo($bar);
      $('<span class="opcua-spacer">').appendTo($bar);
      buttons.forEach(function (b) {
        $bar.append(b);
      });
      return $bar;
    };
    var hint = function (text) {
      return $('<div class="opcua-hint opcua-hint-block">').text(text);
    };

    var $c = $(container).empty();
    $c.append(
      toolbar("Trusted " + opts.peer + "s", [
        button(
          opts.peer + "certs-refresh",
          '<i class="fa fa-refresh"></i>',
          "Refresh",
        ),
      ]),
      hint(opts.peerHint),
      $("<div>").attr("id", peersId),
      toolbar("Certificate authorities", [
        $('<label class="opcua-unit">')
          .attr({
            for: id("ca-trust"),
            title: "Accept every " + opts.peer + " certificate this CA issued",
          })
          .append(
            $('<input type="checkbox" checked>').attr("id", id("ca-trust")),
            " trust",
          ),
        button("ca-add", '<i class="fa fa-plus"></i> CA'),
        button("crl-add", '<i class="fa fa-plus"></i> CRL'),
        button(
          "authorities-refresh",
          '<i class="fa fa-refresh"></i>',
          "Refresh",
        ),
      ]),
      hint(opts.caHint),
      $("<div>").attr("id", id("authorities")),
      toolbar(Self + " certificate", [
        button(
          "owncert-download",
          '<i class="fa fa-download"></i>',
          "Download, for the " + opts.peer + "s that must trust it",
        ),
        button(
          "owncert-renew",
          "Renew",
          "New self-signed certificate with the same key and URI",
        ),
        button("owncert-csr", "CSR", "Certificate signing request for a CA"),
        button(
          "owncert-install",
          '<i class="fa fa-upload"></i>',
          "Install the certificate the CA signed from the CSR",
        ),
      ]),
      hint(opts.ownHint),
      $("<div>").attr("id", id("owncert")),
    );

    function failed(xhr) {
      return (
        (xhr && xhr.responseJSON && xhr.responseJSON.error) ||
        (xhr && xhr.statusText) ||
        "Request failed"
      );
    }
    function certName(c) {
      var cn = /CN=([^,]+)/.exec(c.subject || "");
      return cn ? cn[1] : c.applicationUri || c.file;
    }
    function thumb(c) {
      return $('<div class="opcua-cert-meta opcua-cert-thumb">').text(
        "SHA-1 " + c.thumbprint.toUpperCase().match(/../g).join(":"),
      );
    }
    function rowButton(text, onClick) {
      return $(
        '<button type="button" class="red-ui-button red-ui-button-small opcua-col-btn">',
      )
        .text(text)
        .on("click", function () {
          var $btn = $(this).prop("disabled", true);
          onClick().then(null, function (err) {
            $btn.prop("disabled", false);
            RED.notify(err.message, "error");
          });
        });
    }
    function upload(path, extra) {
      return E.pickFile(".pem,.der,.crt,.cer,.crl").then(function (file) {
        return E.post(route(path), $.extend({ data: file.data }, extra || {}));
      });
    }

    // Certificates of the other side
    function peerRow(c, trusted) {
      var $row = $('<div class="opcua-table-row">');
      var $text = $('<div class="opcua-col-grow">').appendTo($row);
      $('<div class="opcua-cert-name">')
        .append(
          $('<i class="fa">').addClass(
            trusted
              ? "fa-check-circle opcua-cert-trusted"
              : "fa-ban opcua-cert-rejected",
          ),
        )
        .append(
          document.createTextNode(
            " " + certName(c) + (trusted ? "" : " (rejected)"),
          ),
        )
        .appendTo($text);
      $('<div class="opcua-cert-meta">')
        .text(
          (c.applicationUri ? c.applicationUri + " · " : "") +
            "valid until " +
            String(c.validTo).slice(0, 10),
        )
        .appendTo($text);
      thumb(c).appendTo($text);
      rowButton(trusted ? "Remove trust" : "Trust", function () {
        return E.post(
          route("/" + opts.peersPath + "/" + (trusted ? "reject" : "trust")),
          {
            thumbprint: c.thumbprint,
          },
        ).then(reloadPeers);
      }).appendTo($row);
      return $row;
    }
    function reloadPeers() {
      var $list = $("#" + peersId);
      return $.getJSON(route("/" + opts.peersPath)).then(
        function (data) {
          $list.empty();
          (data.rejected || []).forEach(function (c) {
            $list.append(peerRow(c, false));
          });
          (data.trusted || []).forEach(function (c) {
            $list.append(peerRow(c, true));
          });
          if (!$list.children().length) {
            $('<div class="opcua-empty">')
              .text(
                "No " +
                  opts.peer +
                  " certificate yet. Deploy and connect once, then refresh.",
              )
              .appendTo($list);
          }
        },
        function (xhr) {
          $list
            .empty()
            .append(
              $('<div class="opcua-empty">').text(
                "Cannot list " + opts.peer + " certificates: " + failed(xhr),
              ),
            );
        },
      );
    }

    // Certificate authorities
    function authorityRow(c) {
      var $row = $('<div class="opcua-table-row">');
      var $text = $('<div class="opcua-col-grow">').appendTo($row);
      var ok = c.crl && !c.crlExpired;
      $('<div class="opcua-cert-name">')
        .append(
          $('<i class="fa">').addClass(
            ok
              ? "fa-check-circle opcua-cert-trusted"
              : "fa-exclamation-triangle opcua-cert-rejected",
          ),
        )
        .append(
          document.createTextNode(
            " " + certName(c) + (c.trusted ? "" : " (chain only)"),
          ),
        )
        .appendTo($text);
      var crl = !c.crl
        ? "No revocation list: " +
          opts.peer +
          "s it issued are refused (BadCertificateRevocationUnknown). Add its CRL."
        : "CRL of " +
          c.crl.thisUpdate.slice(0, 10) +
          (c.crl.nextUpdate
            ? ", next update " + c.crl.nextUpdate.slice(0, 10)
            : "") +
          ", " +
          c.crl.revoked +
          " revoked" +
          (c.crlExpired ? " (outdated: add the current CRL)" : "");
      $('<div class="opcua-cert-meta">').text(crl).appendTo($text);
      $('<div class="opcua-cert-meta">')
        .text("valid until " + String(c.validTo).slice(0, 10))
        .appendTo($text);
      thumb(c).appendTo($text);
      rowButton("Remove", function () {
        return E.post(route("/authorities/remove"), {
          thumbprint: c.thumbprint,
        }).then(reloadAuthorities);
      }).appendTo($row);
      return $row;
    }
    function reloadAuthorities() {
      var $list = $("#" + id("authorities"));
      return $.getJSON(route("/authorities")).then(
        function (list) {
          $list.empty();
          list.forEach(function (c) {
            $list.append(authorityRow(c));
          });
          if (!list.length) {
            $('<div class="opcua-empty">')
              .text("No certificate authority.")
              .appendTo($list);
          }
        },
        function (xhr) {
          $list
            .empty()
            .append(
              $('<div class="opcua-empty">').text(
                "Cannot list certificate authorities: " + failed(xhr),
              ),
            );
        },
      );
    }
    $("#" + id("ca-add")).on("click", function () {
      upload("/authorities", {
        trust: $("#" + id("ca-trust")).is(":checked"),
      }).then(
        function () {
          reloadAuthorities();
          reloadPeers();
        },
        function (err) {
          RED.notify(err.message, "error");
        },
      );
    });
    $("#" + id("crl-add")).on("click", function () {
      upload("/authorities/crl").then(reloadAuthorities, function (err) {
        RED.notify(err.message, "error");
      });
    });

    // Own certificate
    var ownCert = null;
    function showOwnCert(c) {
      ownCert = c && c.thumbprint ? c : null;
      var $box = $("#" + id("owncert")).empty();
      if (!ownCert) {
        $('<div class="opcua-empty">')
          .text(
            opts.self === "client"
              ? "Created at the first secured connection."
              : "Created when the server starts.",
          )
          .appendTo($box);
        return;
      }
      var $row = $('<div class="opcua-table-row">').appendTo($box);
      var $text = $('<div class="opcua-col-grow">').appendTo($row);
      $('<div class="opcua-cert-name">')
        .append(
          $('<i class="fa">').addClass(
            c.expiresSoon
              ? "fa-exclamation-triangle opcua-cert-rejected"
              : "fa-id-card-o",
          ),
        )
        .append(document.createTextNode(" " + certName(c)))
        .appendTo($text);
      $('<div class="opcua-cert-meta">').text(c.applicationUri).appendTo($text);
      $('<div class="opcua-cert-meta">')
        .text(
          (c.selfSigned
            ? "self-signed"
            : "issued by " +
              (/CN=([^,]+)/.exec(c.issuer || "") || [0, c.issuer])[1]) +
            " · valid until " +
            c.validTo.slice(0, 10) +
            (c.daysLeft < 0 ? " (expired)" : " (" + c.daysLeft + " days)"),
        )
        .appendTo($text);
      thumb(c).appendTo($text);
    }
    function reloadOwnCert() {
      return $.getJSON(route("/" + opts.ownPath)).then(
        showOwnCert,
        function (xhr) {
          $("#" + id("owncert"))
            .empty()
            .append(
              $('<div class="opcua-empty">').text(
                "Cannot read the " + opts.self + " certificate: " + failed(xhr),
              ),
            );
        },
      );
    }
    var applies =
      opts.self === "client"
        ? "connections use it after the next deploy"
        : "the server uses it after the next deploy";
    $("#" + id("owncert-download")).on("click", function () {
      if (ownCert)
        E.download("node-red-opcua-" + opts.self + ".pem", ownCert.pem);
    });
    $("#" + id("owncert-renew")).on("click", function () {
      var $btn = $(this).prop("disabled", true);
      E.post(route("/" + opts.ownPath + "/renew"), {}).then(
        function (c) {
          $btn.prop("disabled", false);
          showOwnCert(c);
          RED.notify(
            "New " +
              opts.self +
              " certificate created. " +
              Peer +
              "s that trusted the old one must trust this one; " +
              applies +
              ".",
            "warning",
          );
        },
        function (err) {
          $btn.prop("disabled", false);
          RED.notify(err.message, "error");
        },
      );
    });
    $("#" + id("owncert-csr")).on("click", function () {
      E.post(route("/" + opts.ownPath + "/csr"), {}).then(
        function (r) {
          E.download("node-red-opcua-" + opts.self + ".csr", r.csr);
        },
        function (err) {
          RED.notify(err.message, "error");
        },
      );
    });
    $("#" + id("owncert-install")).on("click", function () {
      upload("/" + opts.ownPath + "/install").then(
        function (c) {
          showOwnCert(c);
          RED.notify(
            "Signed " + opts.self + " certificate installed; " + applies + ".",
            "success",
          );
        },
        function (err) {
          RED.notify(err.message, "error");
        },
      );
    });

    $("#" + id(opts.peer + "certs-refresh")).on("click", reloadPeers);
    $("#" + id("authorities-refresh")).on("click", reloadAuthorities);

    var loaded = false;
    return {
      load: function () {
        if (loaded) return;
        loaded = true;
        reloadPeers();
        reloadAuthorities();
        reloadOwnCert();
      },
      reloadPeers: reloadPeers,
    };
  };

  /** All opcua-endpoint config nodes as [{ id, label }]. */
  E.endpoints = function () {
    var list = [];
    RED.nodes.eachConfig(function (n) {
      if (n.type === "opcua-endpoint") {
        list.push({ id: n.id, label: n.name || n.endpointUrl || n.id });
      }
    });
    return list;
  };

  /** Fills a <datalist> with the given values. */
  E.datalist = function (id, values) {
    var $dl = $("#" + id);
    $dl.empty();
    values.forEach(function (v) {
      $("<option>").attr("value", v).appendTo($dl);
    });
  };

  // --- Certificate upload --------------------------------------------------

  function formatSize(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / 1048576).toFixed(1) + " MB";
  }

  /**
   * Turns a .cert-dropzone into a drag-and-drop / click upload that stores
   * the uploaded file's path in the hidden input `inputId`.
   */
  E.certUpload = function (dropzoneId, inputId, routePrefix) {
    var $dropzone = $("#" + dropzoneId);
    var $input = $("#" + inputId);
    var $fileInput = $dropzone.find(".cert-file-input");
    var $status = $dropzone.find(".cert-status");
    var $icon = $dropzone.find(".cert-icon");
    var idleText = "Drop a file here or click to choose one";

    function showFile(text) {
      $icon
        .removeClass("fa-cloud-upload fa-spinner fa-spin")
        .addClass("fa-check-circle");
      $status.text(text);
      $dropzone.removeClass("upload-error").addClass("has-file");
    }
    function showIdle(text, isError) {
      $icon
        .removeClass("fa-check-circle fa-spinner fa-spin")
        .addClass("fa-cloud-upload");
      $status.text(text || idleText);
      $dropzone.removeClass("has-file").toggleClass("upload-error", !!isError);
    }

    if ($input.val()) showFile($input.val().split("/").pop());
    else showIdle();

    $dropzone.on("click", function (e) {
      if ($(e.target).closest(".cert-clear").length) return;
      if (e.target === $fileInput[0]) return;
      $fileInput.trigger("click");
    });
    $dropzone.on("dragover", function (e) {
      e.preventDefault();
      e.stopPropagation();
      $dropzone.addClass("drag-over");
    });
    $dropzone.on("dragleave", function (e) {
      e.preventDefault();
      e.stopPropagation();
      $dropzone.removeClass("drag-over");
    });
    $dropzone.on("drop", function (e) {
      e.preventDefault();
      e.stopPropagation();
      $dropzone.removeClass("drag-over");
      var files = e.originalEvent.dataTransfer.files;
      if (files.length > 0) upload(files[0]);
    });
    $fileInput.on("change", function () {
      if (this.files.length > 0) upload(this.files[0]);
      this.value = "";
    });
    $dropzone.find(".cert-clear").on("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      $input.val("");
      showIdle();
    });

    function upload(file) {
      $icon
        .removeClass("fa-cloud-upload fa-check-circle")
        .addClass("fa-spinner fa-spin");
      $status.text("Uploading...");
      var reader = new FileReader();
      reader.onload = function (ev) {
        var base64 = ev.target.result.split(",")[1];
        E.post(routePrefix + "/upload-cert", {
          filename: file.name,
          content: base64,
        }).then(
          function (resp) {
            $input.val(resp.path);
            showFile(resp.filename + " (" + formatSize(resp.size) + ")");
          },
          function (err) {
            showIdle(err.message, true);
          },
        );
      };
      reader.readAsDataURL(file);
    }
  };

  // --- NodeId picker -------------------------------------------------------

  /**
   * Opens a tray that browses an endpoint's address space and lets the user
   * pick one node.
   *
   * opts.endpointId  preselected endpoint (any opcua-endpoint if missing)
   * opts.classes     selectable NodeClasses, e.g. ["Variable"]; all if empty
   * opts.title       tray title
   * opts.onPick(ref, parentRef, endpointId)
   *                  ref: { nodeId, browseName, displayName, nodeClass,
   *                  dataType } as returned by the browse route
   */
  E.pickNodeId = function (opts) {
    opts = opts || {};
    var classes = opts.classes || [];
    var chosen = null;
    var endpoints = E.endpoints();
    var endpointId =
      opts.endpointId && RED.nodes.node(opts.endpointId)
        ? opts.endpointId
        : endpoints.length
          ? endpoints[0].id
          : "";

    function selectable(ref) {
      return !classes.length || classes.indexOf(ref.nodeClass) !== -1;
    }

    RED.tray.show({
      title: opts.title || "Select a node",
      buttons: [
        {
          id: "opcua-picker-cancel",
          text: "Cancel",
          click: function () {
            RED.tray.close();
          },
        },
        {
          id: "opcua-picker-ok",
          text: "Select",
          class: "primary",
          click: function () {
            if (!chosen) return;
            var pick = chosen;
            // Node-RED detaches the dialog below while this tray is open and
            // re-attaches it only when the close animation has finished, so
            // the choice is handed over in the close callback. Before that,
            // an ID lookup in the dialog below finds nothing.
            RED.tray.close(function () {
              if (opts.onPick) opts.onPick(pick.ref, pick.parent, endpointId);
            });
          },
        },
      ],
      open: function (tray) {
        var $body = tray.find(".red-ui-tray-body");
        var $root = $('<div class="opcua-picker"></div>').appendTo($body);
        $body.css("height", "100%");

        var $bar = $('<div class="opcua-picker-bar"></div>').appendTo($root);
        $("<label>").text("Endpoint").css({ margin: 0 }).appendTo($bar);
        var $ep = $("<select></select>").appendTo($bar);
        endpoints.forEach(function (ep) {
          $("<option>").val(ep.id).text(ep.label).appendTo($ep);
        });
        $ep.val(endpointId);

        var hint = classes.length
          ? "Selectable: " + classes.join(", ") + ". Double-click to select."
          : "Double-click a node to select it.";
        $('<div class="opcua-picker-status"></div>').text(hint).appendTo($root);
        var $tree = $('<div class="opcua-picker-tree"></div>').appendTo($root);
        var $choice = $('<div class="opcua-picker-choice"></div>').appendTo(
          $root,
        );
        $("#opcua-picker-ok").addClass("disabled").prop("disabled", true);

        function choose(ref, parent, $row) {
          chosen = { ref: ref, parent: parent };
          $tree.find(".opcua-selected").removeClass("opcua-selected");
          $row.addClass("opcua-selected");
          $choice.text(ref.nodeId);
          $("#opcua-picker-ok").removeClass("disabled").prop("disabled", false);
        }

        function load(nodeId, $container, parent, autoOpen) {
          var $status = $('<div class="opcua-picker-status"></div>')
            .text("Loading...")
            .css("padding-left", "8px")
            .appendTo($container);
          E.post("opcua-browse-client/browse", {
            endpointId: endpointId,
            nodeId: nodeId,
          }).then(
            function (resp) {
              $status.remove();
              var refs = resp.references || [];
              if (!refs.length) {
                $('<div class="opcua-picker-status"></div>')
                  .text("No child nodes")
                  .css("padding-left", "8px")
                  .appendTo($container);
                return;
              }
              var $ul = $("<ul></ul>").appendTo($container);
              refs.forEach(function (ref) {
                var $li = $("<li></li>").appendTo($ul);
                var $row = $('<div class="opcua-picker-row"></div>').appendTo(
                  $li,
                );
                var $toggle = $('<span class="opcua-picker-toggle"></span>')
                  .appendTo($row)
                  .html(
                    ref.hasChildren ? '<i class="fa fa-caret-right"></i>' : "",
                  );
                $('<span class="opcua-picker-name"></span>')
                  .text(ref.displayName || ref.browseName)
                  .appendTo($row);
                $('<span class="opcua-picker-meta"></span>')
                  .text(
                    ref.nodeClass + (ref.dataType ? ", " + ref.dataType : ""),
                  )
                  .appendTo($row);
                if (selectable(ref)) {
                  $row.addClass("opcua-selectable");
                  $row.on("click", function (e) {
                    if ($(e.target).closest(".opcua-picker-toggle").length)
                      return;
                    choose(ref, parent, $row);
                  });
                  $row.on("dblclick", function () {
                    choose(ref, parent, $row);
                    $("#opcua-picker-ok").trigger("click");
                  });
                }
                var loaded = false;
                function toggle() {
                  if (!ref.hasChildren) return;
                  var $icon = $toggle.find(".fa");
                  if (!loaded) {
                    loaded = true;
                    $icon
                      .removeClass("fa-caret-right")
                      .addClass("fa-caret-down");
                    load(ref.nodeId, $li, ref, false);
                    return;
                  }
                  var $kids = $li.children("ul, .opcua-picker-status");
                  $kids.toggle();
                  $icon.toggleClass("fa-caret-right fa-caret-down");
                }
                $toggle.on("click", toggle);
                if (!selectable(ref)) $row.on("dblclick", toggle);
                if (autoOpen && ref.browseName === "Objects") toggle();
              });
            },
            function (err) {
              $status.addClass("opcua-error").text(err.message);
            },
          );
        }

        function reload() {
          chosen = null;
          $choice.text("");
          $("#opcua-picker-ok").addClass("disabled").prop("disabled", true);
          $tree.empty();
          if (!endpointId) {
            $('<div class="opcua-picker-status opcua-error"></div>')
              .text("Add an OPC UA endpoint first.")
              .css("padding-left", "8px")
              .appendTo($tree);
            return;
          }
          load("RootFolder", $tree, null, true);
        }
        $ep.on("change", function () {
          endpointId = $ep.val();
          reload();
        });
        reload();
      },
    });
  };

  /**
   * Adds a browse button after `$input` that opens the picker and writes the
   * chosen NodeId into the input.
   *
   * opts.endpoint()  returns the endpoint id to browse
   * opts.classes, opts.title as for pickNodeId
   * opts.onPick(ref, parent, endpointId) optional extra handling
   * opts.compact     icon-only button for table rows
   */
  E.attachPicker = function ($input, opts) {
    opts = opts || {};
    var $btn = $(
      '<button type="button" class="red-ui-button opcua-picker-btn" title="Browse the server"></button>',
    );
    if (opts.compact) $btn.html('<i class="fa fa-sitemap"></i>');
    else $btn.text("Browse");
    $input.after($btn);
    $btn.on("click", function () {
      E.pickNodeId({
        endpointId: opts.endpoint ? opts.endpoint() : "",
        classes: opts.classes,
        title: opts.title,
        onPick: function (ref, parent, endpointId) {
          $input.val(ref.nodeId).trigger("change");
          if (opts.onPick) opts.onPick(ref, parent, endpointId);
        },
      });
    });
    return $btn;
  };

  window.OpcUaEditor = E;
})();
