' Copyright (c) 2026 nostalgex-roku contributors, MIT License.
' Load Values.brs, SharedGuide.brs and PairingPreviewTask.brs with the brs interpreter.
sub Main()
    g = GetGlobalAA()
    for each test in [
        { name: "ok", expected: "verified", cleanup: "recover" }
        { name: "cached-server", expected: "verified", cleanup: "recover" }
        { name: "unreachable-plex", expected: "plex_unreachable", cleanup: "" }
        { name: "guide-unavailable", expected: "guide_failed", cleanup: "recover" }
        { name: "malformed-guide", expected: "guide_failed", cleanup: "recover" }
        { name: "foreign-source", expected: "guide_failed", cleanup: "recover" }
        { name: "empty-guide", expected: "guide_empty", cleanup: "recover" }
        { name: "wrong-proof", expected: "proof_failed", cleanup: "cancel" }
        { name: "lost-issuance", expected: "issue_failed", cleanup: "recover" }
        { name: "unsecured", expected: "unavailable", cleanup: "" }
    ]
        g.previewTest = { name: test.name, cleanup: "", requests: 0, guideReads: 0, resolved: false }
        servers = [
            { machineIdentifier: "other" }
            { machineIdentifier: "another" }
            { machineIdentifier: "fixture-plex", checked: false, uri: "", accessToken: "fixture-server-token" }
        ]
        if test.name = "cached-server" then
            servers[2].checked = true
            servers[2].uri = "https://plex.example.test"
        end if
        g.previewTest.servers = FormatJson(servers)
        origin = "https://preview.example.test"
        if test.name = "unsecured" then origin = "http://preview.example.test"
        m.top = { origin: origin, providerServerId: "fixture-plex", cancel: false }
        g.previewTest.top = m.top
        runPairingPreview()
        if m.top.status <> test.expected or g.previewTest.cleanup <> test.cleanup then
            print "PREVIEW FAILED "; test.name; " "; m.top.status; " "; g.previewTest.cleanup
            return
        end if
        if (test.name = "unsecured" or test.name = "unreachable-plex") and g.previewTest.requests <> 0 then
            print "PREVIEW FAILED pairing started without a usable connection"
            return
        end if
        if test.name = "ok" or test.name = "cached-server" then
            if (test.name = "ok") <> g.previewTest.resolved then
                print "PREVIEW FAILED incorrect Plex address lookup"
                return
            end if
            if m.top.airingCount <> 1 or g.previewTest.guideReads <> 2 or m.top.sharedGuide = invalid then
                print "PREVIEW FAILED guide missing or skipped refresh"
                return
            end if
            channel = m.top.sharedGuide.channels[0]
            block = channel.blocks[0]
            if channel.number <> 11 or block.ratingKey <> "123" or block.serverIndex <> 2 or block.partKey <> invalid or block.line <> "Fixture" then
                print "PREVIEW FAILED wrong mapped airing"
                return
            end if
        end if
    end for
    print "PREVIEW SMOKE PASSED"
end sub

function NxPlexLoadToken() as String
    return "fixture-account-proof"
end function

function NxPlexRegistry() as Object
    return { Read: function(key as String) as String
        if key = "servers" then return GetGlobalAA().previewTest.servers
        return ""
    end function }
end function

function NxPlexResolveSaved(servers as Object, enabled as Object) as Dynamic
    test = GetGlobalAA().previewTest
    if enabled.Count() <> 3 or enabled[0] or enabled[1] or not enabled[2] then return invalid
    if servers[2].checked then return []
    test.resolved = true
    if test.name = "unreachable-plex" then return ["Fixture Plex"]
    servers[2].checked = true
    servers[2].uri = "https://plex.example.test"
    test.servers = FormatJson(servers)
    return []
end function

function NxServerRequest(method as String, url as String, headers as Object, body as String, timeout as Integer, plex as Boolean, certificates as String) as Object
    test = GetGlobalAA().previewTest
    test.requests = test.requests + 1
    code = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    token = "nx_device_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    auth = headers["Authorization"]
    if method <> "POST" or headers.DoesExist("X-Plex-Token") or certificates <> "common:/certs/ca-bundle.crt" then return { code: 400, json: invalid }
    if Instr(1, url, "/requests") > 0 then
        if ParseJson(test.servers)[2].uri = "" then return { code: 400, json: invalid }
        if auth <> invalid or ParseJson(body)["providerServerId"] <> "fixture-plex" then return { code: 400, json: invalid }
        return { code: 201, json: { "deviceCode": code, "userCode": "ABCD-EFGH", "interval": 1, "expiresIn": 30 } }
    end if
    if Instr(1, url, "/api/v1/guide") > 0 then
        test.guideReads = test.guideReads + 1
        query = ParseJson(body)
        if auth <> "Bearer " + token or type(query) <> "roAssociativeArray" then return { code: 400, json: invalid }
        if query.Count() <> 2 or query.fromSec <= 0 or query.toSec <> query.fromSec + 1800 then return { code: 400, json: invalid }
        if test.name = "guide-unavailable" then return { code: 503, json: invalid }
        if test.name = "malformed-guide" then return { code: 200, json: {} }
        page = { airings: [], serverTimeSec: query.fromSec, validUntil: query.fromSec + 11 }
        if test.name = "empty-guide" then return { code: 200, json: page }
        sourceId = "fixture-plex"
        if test.name = "foreign-source" then sourceId = "other-server"
        page.airings.Push({
            title: "Fixture", type: "movie", startSec: query.fromSec - 30, endSec: query.fromSec + 600,
            channel: { id: 51, number: 11, name: "Fixture channel" },
            playback: { providerKind: "plex", providerServerId: sourceId, ratingKey: "123", metadataPath: "/library/metadata/123", partKey: "/ignored" }
        })
        if test.guideReads = 2 then test.top.cancel = true
        return { code: 200, json: page }
    end if
    if body <> "{}" then return { code: 400, json: invalid }
    if Instr(1, url, "/proof-authorization") > 0 then
        if auth <> "Bearer " + code + ".fixture-account-proof" or test.name = "wrong-proof" then return { code: 403, json: invalid }
        return { code: 200, json: { state: "provider_verified" } }
    end if
    if Instr(1, url, "/renew-authorization") > 0 then
        if auth <> "Bearer " + token + ".fixture-account-proof" then return { code: 401, json: invalid }
        return { code: 200, json: { "validUntil": 1800000000 } }
    end if
    if auth <> "Bearer " + code then return { code: 401, json: invalid }
    if Instr(1, url, "/poll-authorization") > 0 then return { code: 200, json: { state: "approved" } }
    if Instr(1, url, "/token-authorization") > 0 then
        if test.name = "lost-issuance" then return { code: -28, json: invalid }
        return { code: 201, json: { token: token } }
    end if
    if Instr(1, url, "/recover-authorization") > 0 then
        test.cleanup = "recover"
        return { code: 200, json: { state: "recovered" } }
    end if
    if Instr(1, url, "/cancel-authorization") > 0 then
        test.cleanup = "cancel"
        return { code: 200, json: { state: "cancelled" } }
    end if
    return { code: 404, json: invalid }
end function
