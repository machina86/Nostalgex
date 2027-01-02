' Copyright (c) 2026 nostalgex-roku contributors, MIT License.
' Load Values.brs, SharedGuide.brs, GuideNav.brs and PairingPreviewTask.brs with the brs interpreter.
sub Main()
    g = GetGlobalAA()
    for each link in [
        { origin: "http://192.168.1.20:8081", code: "0123-4567-89AB-CDEF-0123-4567-89AB-CDEF", expected: "http://192.168.1.20:8081/plex-tuner.html#approve-tv=0123456789ABCDEF0123456789ABCDEF" }
        { origin: "https://sync.example.test", code: "ABCD-2345", expected: "https://sync.example.test/plex-tuner.html#approve-tv=ABCD2345" }
        { origin: "https://sync.example.test/other", code: "ABCD-2345", expected: "" }
        { origin: "https://sync.example.test", code: "bad?code", expected: "" }
    ]
        if NxPairingApprovalUrl(link.origin, link.code) <> link.expected then
            print "PREVIEW FAILED approval URL"
            return
        end if
    end for
    for each address in [
        { input: " HTTPS://Nostalgex.Example:443/ ", expected: "https://nostalgex.example" }
        { input: "192.168.1.10:8443", expected: "https://192.168.1.10:8443" }
        { input: "http://example.test", expected: "" }
        { input: "https://user@example.test", expected: "" }
        { input: "example.test/api/v1/status", expected: "" }
        { input: "example.test:65536", expected: "" }
    ]
        if NxNormalizeSyncOrigin(address.input) <> address.expected then
            print "PREVIEW FAILED address normalization"
            return
        end if
    end for
    for each probe in [
        { address: "192.168.1.10:8080", code: -7, failure: "", expected: "http://192.168.1.10:8080", attempts: 2 }
        { address: "192.168.1.10", code: -7, failure: "", expected: "http://192.168.1.10:8080", attempts: 2 }
        { address: "192.168.1.10:8080", code: -35, failure: "wrong version number", expected: "http://192.168.1.10:8080", attempts: 2 }
        { address: "192.168.1.10:8111", code: -35, failure: "SSL connect error", expected: "https_unavailable", attempts: 1 }
        { address: "192.168.1.10:8111", code: -28, failure: "", expected: "https_unavailable", attempts: 1 }
        { address: "http://192.168.1.10:8111", code: -35, failure: "", expected: "http://192.168.1.10:8111", attempts: 1 }
        { address: "192.168.1.10:8080", code: -60, failure: "", expected: "certificate", attempts: 1 }
        { address: "192.168.1.10:8080", code: -35, failure: "certificate verify failed", expected: "certificate", attempts: 1 }
        { address: "https://192.168.1.10:8080", code: -7, failure: "", expected: "unavailable", attempts: 1 }
        { address: "https://192.168.1.10:8111", code: -35, failure: "SSL connect error", expected: "unavailable", attempts: 1 }
        { address: "192.0.2.10:8080", code: -7, failure: "", expected: "unavailable", attempts: 1 }
        { address: "192.168.1.10", code: 200, failure: "", expected: "https://192.168.1.10", attempts: 1 }
    ]
        g.addressProbe = probe
        probe.requests = 0
        result = NxProbeSyncAddress(probe.address)
        received = NxToStr(result.origin) + NxToStr(result.error)
        if received <> probe.expected or probe.requests <> probe.attempts then
            print "PREVIEW FAILED address probe"; probe.address; " "; received
            return
        end if
    end for
    g.addressProbe = invalid
    nonce = "123456781234432183211234567890ab"
    advert = { service: "nostalgex", apiVersion: 1, nonce: nonce, name: "Fixture Sync",
        origin: "https://preview.example.test", id: "12345678-1234-4123-8123-123456789abc", ready: true }
    parsedAdvert = NxSyncDiscoveryReply(FormatJson(advert), nonce)
    if parsedAdvert = invalid or parsedAdvert.origin <> advert.origin or parsedAdvert.ready <> true then
        print "PREVIEW FAILED valid discovery reply"
        return
    end if
    if NxSyncDiscoveryReply(FormatJson(advert), "different") <> invalid then
        print "PREVIEW FAILED accepted unrelated discovery reply"
        return
    end if
    advert.origin = "http://preview.example.test"
    if NxSyncDiscoveryReply(FormatJson(advert), nonce) <> invalid then
        print "PREVIEW FAILED accepted insecure discovery origin"
        return
    end if
    for each test in [
        { name: "ok", expected: "closed", cleanup: "", saved: true }
        { name: "busy-page", expected: "closed", cleanup: "", saved: true }
        { name: "cached-guide", expected: "closed", cleanup: "", saved: true }
        { name: "rolled-window", expected: "closed", cleanup: "", saved: true }
        { name: "cached-server", expected: "closed", cleanup: "", saved: true }
        { name: "resume", expected: "closed", cleanup: "", saved: true }
        { name: "disconnect", expected: "disconnected", cleanup: "revoke", saved: false }
        { name: "unreachable-plex", expected: "plex_unreachable", cleanup: "", saved: false }
        { name: "malformed-guide", expected: "guide_failed", cleanup: "", saved: true }
        { name: "foreign-source", expected: "guide_failed", cleanup: "", saved: true }
        { name: "revoked-device", expected: "pair_again", cleanup: "", saved: false }
        { name: "wrong-proof", expected: "proof_failed", cleanup: "cancel", saved: false }
        { name: "lost-issuance", expected: "issue_failed", cleanup: "recover", saved: false }
        { name: "unsecured", expected: "unavailable", cleanup: "", saved: false }
        { name: "manual-first", expected: "closed", cleanup: "", saved: true, manual: true }
        { name: "manual-resume", expected: "closed", cleanup: "", saved: true, manual: true }
        { name: "manual-not-ready", expected: "server_not_ready", cleanup: "", saved: false, manual: true }
        { name: "manual-incompatible", expected: "unavailable", cleanup: "", saved: false, manual: true }
        { name: "manual-server-changed", expected: "server_changed", cleanup: "", saved: true, manual: true }
        { name: "discovery-mismatch", expected: "discovery_mismatch", cleanup: "", saved: false, manual: true }
    ]
        NxPreviewForgetToken()
        g.previewTest = { name: test.name, cleanup: "", requests: 0, guideReads: 0, renewals: 0, resolved: false, begins: 0 }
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
        resume = test.name = "resume" or test.name = "manual-resume"
        if resume or test.name = "disconnect" or test.name = "revoked-device" or test.name = "manual-server-changed" then
            knownId = ""
            if test.manual = true then knownId = "12345678-1234-4123-8123-123456789abc"
            if test.name = "manual-server-changed" then knownId = "98765432-1234-4123-8123-123456789abc"
            if not NxPreviewSaveToken(origin, "fixture-plex", "nx_device_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", knownId) then
                print "PREVIEW FAILED save"
                return
            end if
        end if
        m.top = { origin: origin, providerServerId: "fixture-plex", cancel: false, disconnect: test.name = "disconnect", manualOrigin: test.manual = true }
        if test.name = "discovery-mismatch" then m.top.advertisedServerId = "98765432-1234-4123-8123-123456789abc"
        g.previewTest.top = m.top
        runPairingPreview()
        if m.top.status <> test.expected or g.previewTest.cleanup <> test.cleanup then
            print "PREVIEW FAILED "; test.name; " "; m.top.status; " "; g.previewTest.cleanup
            return
        end if
        if (NxPreviewSavedToken(origin, "fixture-plex") <> "") <> test.saved then
            print "PREVIEW FAILED wrong saved pairing "; test.name
            return
        end if
        if NxPreviewSavedToken(origin, "other-plex") <> "" or NxPreviewSavedToken("https://other.test", "fixture-plex") <> "" then
            print "PREVIEW FAILED reused the link outside its configured source or origin"
            return
        end if
        if (test.name = "unsecured" or test.name = "unreachable-plex") and g.previewTest.requests <> 0 then
            print "PREVIEW FAILED pairing started without a usable connection"
            return
        end if
        if test.manual = true then
            if test.expected <> "closed" and g.previewTest.requests <> 1 then
                print "PREVIEW FAILED sent a request after rejecting manual server"
                return
            end if
            if test.expected = "closed" and NxSavedSyncOrigin() <> origin then
                print "PREVIEW FAILED manual address was not saved"
                return
            end if
        end if
        if test.expected = "closed" then
            if (test.name <> "cached-server") <> g.previewTest.resolved or (not resume) <> (g.previewTest.begins = 1) then
                print "PREVIEW FAILED incorrect Plex lookup or duplicate pairing"
                return
            end if
            expectedReads = 3
            if test.name = "busy-page" then expectedReads = 4
            if test.name = "cached-guide" then expectedReads = 5
            if test.name = "rolled-window" then expectedReads = 6
            if m.top.airingCount <> 19 or g.previewTest.guideReads <> expectedReads or m.top.sharedGuide = invalid then
                print "PREVIEW FAILED guide missing or skipped a page"
                return
            end if
            if g.previewTest.renewals <> 0 then
                print "PREVIEW FAILED a current grant was renewed during the initial guide read"
                return
            end if
            if test.name = "cached-guide" and m.top.sharedGuide.validUntil <> g.previewTest.renewedGuideUntil then
                print "PREVIEW FAILED guide expiry was not renewed"
                return
            end if
            channels = m.top.sharedGuide.channels
            bundle = m.top.sharedGuide.bundles[0]
            block = channels[0].blocks[0]
            if channels.Count() <> 18 or channels[0].blocks.Count() <> 2 or channels[17].number <> 28 then
                print "PREVIEW FAILED continuation channels were not merged"
                return
            end if
            if bundle.name <> "Fixture Bundle" or bundle.channelIDs.Count() <> 17 then
                print "PREVIEW FAILED continuation bundles were not merged"
                return
            end if
            targets = NxGuideJumpTargets(m.top.sharedGuide.bundles, m.top.sharedGuide.enabledBundles, invalid, channels)
            if targets.Count() <> 2 or targets[1].name <> "Later Bundle" or targets[1].channel <> 17 then
                print "PREVIEW FAILED bundle on a later page was not a sidebar target"
                return
            end if
            if block.videoCodec <> "hevc" or block.audioCodec <> "eac3" or channels[17].blocks[0].videoCodec <> "" then
                print "PREVIEW FAILED source codecs or legacy airing"
                return
            end if
            if block.ratingKey <> "123" or block.serverIndex <> 2 or block.partKey <> invalid or block.line <> "Fixture" then
                print "PREVIEW FAILED wrong mapped airing"
                return
            end if
        end if
    end for
    NxPreviewForgetToken()
    print "PREVIEW SMOKE PASSED"
end sub

function NxPlexLoadToken() as String
    return "fixture-account-proof"
end function

function NxServerSyncRegistry() as Object
    return {
        Read: function(key as String) as String
            return NxToStr(GetGlobalAA().fixtureDevice)
        end function
        Write: function(key as String, value as String) as Boolean
            GetGlobalAA().fixtureDevice = value
            return true
        end function
        Delete: function(key as String) as Boolean
            GetGlobalAA().fixtureDevice = ""
            return true
        end function
        Flush: function() as Boolean
            return true
        end function
    }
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
    probe = GetGlobalAA().addressProbe
    if probe <> invalid then
        probe.requests = probe.requests + 1
        if method <> "GET" or headers.Count() <> 1 or body <> "" then return { code: 400 }
        protectedHttp = Left(url, 7) = "http://"
        if not protectedHttp and probe.code <> 200 then return { code: probe.code, failure: probe.failure }
        capability = "roku_pairing"
        if protectedHttp then capability = "roku_http_pairing"
        return { code: 200, json: { service: "nostalgex", apiVersion: 1, capabilities: [capability],
            server: { id: "12345678-1234-4123-8123-123456789abc" } } }
    end if
    test = GetGlobalAA().previewTest
    test.requests = test.requests + 1
    code = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    token = "nx_device_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    auth = headers["Authorization"]
    if method = "GET" and Instr(1, url, "/api/v1/status") > 0 then
        if test.requests <> 1 or auth <> invalid or body <> "" or certificates <> "common:/certs/ca-bundle.crt" then
            return { code: 400, json: invalid }
        end if
        capabilities = ["roku_pairing"]
        if test.name = "manual-incompatible" then capabilities = []
        return { code: 200, json: { service: "nostalgex", apiVersion: 1, capabilities: capabilities,
            server: { id: "12345678-1234-4123-8123-123456789abc" },
            pairing: { available: test.name <> "manual-not-ready" } } }
    end if
    if method <> "POST" or headers.DoesExist("X-Plex-Token") or certificates <> "common:/certs/ca-bundle.crt" then return { code: 400, json: invalid }
    if Instr(1, url, "/requests") > 0 then
        test.begins = test.begins + 1
        if ParseJson(test.servers)[2].uri = "" then return { code: 400, json: invalid }
        if auth <> invalid or ParseJson(body)["providerServerId"] <> "fixture-plex" then return { code: 400, json: invalid }
        return { code: 201, json: { "deviceCode": code, "userCode": "ABCD-EFGH", "interval": 1, "expiresIn": 30 } }
    end if
    if Instr(1, url, "/api/v1/guide") > 0 then
        test.guideReads = test.guideReads + 1
        if test.name = "revoked-device" then return { code: 401, json: invalid }
        query = ParseJson(body)
        if auth <> "Bearer " + token or type(query) <> "roAssociativeArray" then return { code: 400, json: invalid }
        ' The server matches the JSON field names exactly.
        query.SetModeCaseSensitive()
        if not query.DoesExist("fromSec") or not query.DoesExist("toSec") or not query.DoesExist("allChannels") then
            print "PREVIEW FAILED case-sensitive guide request fields"
            return { code: 422, json: invalid }
        end if
        if query.allChannels <> true or query.fromSec <= 0 or query.toSec <> query.fromSec + 9000 then return { code: 422, json: invalid }
        if test.name = "malformed-guide" then return { code: 200, json: {} }
        sourceId = "fixture-plex"
        if test.name = "foreign-source" then sourceId = "other-server"
        now = CreateObject("roDateTime").AsSeconds()
        cursor = "17.ccccccccccccccccccccccccccccccccccccccccccc"
        page = { airings: [], serverTimeSec: now, validUntil: now + 11, fromSec: query.fromSec, toSec: query.toSec,
            configRevision: "revision", generation: "generation", nextCursor: invalid }
        cacheTag = "ddddddddddddddddddddddddddddddddddddddddddd"
        rolled = test.name = "rolled-window"
        busy = test.name = "busy-page"
        if test.name = "cached-guide" or rolled then page.cacheTag = cacheTag
        if test.guideReads = 1 or (rolled and test.guideReads = 4) then
            if query.cursor <> invalid or query.ifCacheTag <> invalid then return { code: 422, json: invalid }
            if rolled and test.guideReads = 4 and query.fromSec <= test.fromSec then return { code: 422, json: invalid }
            test.fromSec = query.fromSec
            page.nextCursor = cursor
            for id = 51 to 67
                page.airings.Push(fixtureAiring(id, query.fromSec - 30, query.fromSec + 600, sourceId))
            end for
        else if busy and test.guideReads = 2 then
            if query.cursor <> cursor or query.fromSec <> test.fromSec then return { code: 422, json: invalid }
            return { code: 503, json: { error: { code: "guide_busy" } } }
        else if test.guideReads = 2 or (busy and test.guideReads = 3) or (rolled and test.guideReads = 5) then
            if query.cursor <> cursor or query.fromSec <> test.fromSec then return { code: 422, json: invalid }
            page.airings.Push(fixtureAiring(51, query.fromSec + 600, query.fromSec + 1200, sourceId))
            laterAiring = fixtureAiring(68, query.fromSec, query.fromSec + 600, sourceId)
            laterAiring.Delete("videoCodec")
            laterAiring.Delete("audioCodec")
            laterAiring.channel.bundle = { id: "later", name: "Later Bundle" }
            page.airings.Push(laterAiring)
        else if test.name = "cached-guide" and test.guideReads = 3 then
            if query["ifCacheTag"] <> cacheTag then return { code: 422, json: invalid }
            return { code: 503, json: { error: { code: "guide_verification_pending" } } }
        else if test.name = "cached-guide" and test.guideReads = 4 then
            if test.top.status <> "guide" then return { code: 422, json: invalid }
            if test.top.guideNotice <> "Checking Plex access…" then return { code: 422, json: invalid }
            if query["ifCacheTag"] <> cacheTag or query.fromSec <> test.fromSec or query.cursor <> invalid then return { code: 422, json: invalid }
            page.unchanged = true
            page.Delete("airings")
            page.Delete("nextCursor")
            test.renewedGuideUntil = page.validUntil
        else if rolled and test.guideReads = 3 then
            if query["ifCacheTag"] <> cacheTag then return { code: 422, json: invalid }
            return { code: 503, json: { error: { code: "guide_unavailable" } } }
        else
            test.top.cancel = true
        end if
        return { code: 200, json: page }
    end if
    if Instr(1, url, "/revoke-authorization") > 0 then
        if auth <> "Bearer " + token or body <> "{}" then return { code: 400, json: invalid }
        test.cleanup = "revoke"
        return { code: 200, json: { state: "revoked" } }
    end if
    if body <> "{}" then return { code: 400, json: invalid }
    if Instr(1, url, "/proof-authorization") > 0 then
        if auth <> "Bearer " + code + ".fixture-account-proof" or test.name = "wrong-proof" then return { code: 403, json: invalid }
        return { code: 200, json: { state: "provider_verified" } }
    end if
    if Instr(1, url, "/renew-authorization") > 0 then
        test.renewals = test.renewals + 1
        if auth <> "Bearer " + token + ".fixture-account-proof" then return { code: 401, json: invalid }
        if test.name = "revoked-device" then return { code: 401, json: invalid }
        return { code: 200, json: { "validUntil": CreateObject("roDateTime").AsSeconds() + 300 } }
    end if
    if auth <> "Bearer " + code then return { code: 401, json: invalid }
    if Instr(1, url, "/poll-authorization") > 0 then return { code: 200, json: { state: "approved" } }
    if Instr(1, url, "/token-managed-authorization") > 0 then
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


function fixtureAiring(id as Integer, startSec as LongInteger, endSec as LongInteger, sourceId as String) as Object
    return {
        videoCodec: "hevc", audioCodec: "eac3", title: "Fixture", type: "movie", startSec: startSec, endSec: endSec,
        channel: { id: id, number: id - 40, name: "Fixture channel", bundle: { id: "fixture", name: "Fixture Bundle" } },
        playback: { providerKind: "plex", providerServerId: sourceId, ratingKey: "123", metadataPath: "/library/metadata/123", partKey: "/ignored" }
    }
end function
