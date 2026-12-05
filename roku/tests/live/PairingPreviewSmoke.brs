' Copyright (c) 2026 nostalgex-roku contributors, MIT License.
' Run with the repo-pinned brs interpreter and components/PairingPreviewTask.brs.
sub Main()
    g = GetGlobalAA()
    for each test in [
        { name: "ok", expected: "verified", cleanup: "recover" }
        { name: "wrong-proof", expected: "proof_failed", cleanup: "cancel" }
        { name: "lost-issuance", expected: "issue_failed", cleanup: "recover" }
        { name: "unsecured", expected: "unavailable", cleanup: "" }
    ]
        g.previewTest = { name: test.name, cleanup: "", requests: 0 }
        origin = "https://preview.example.test"
        if test.name = "unsecured" then origin = "http://preview.example.test"
        m.top = { origin: origin, providerServerId: "fixture-plex", cancel: false }
        runPairingPreview()
        if m.top.status <> test.expected or g.previewTest.cleanup <> test.cleanup then
            print "PREVIEW FAILED "; test.name; " "; m.top.status; " "; g.previewTest.cleanup
            return
        end if
        if test.name = "unsecured" and g.previewTest.requests <> 0 then
            print "PREVIEW FAILED unsecured preview made a request"
            return
        end if
    end for
    print "PREVIEW SMOKE PASSED"
end sub

function NxPlexLoadToken() as String
    return "fixture-account-proof"
end function

function NxToStr(value as Dynamic) as String
    if type(value) = "String" or type(value) = "roString" then return value
    return ""
end function

function NxServerRequest(method as String, url as String, headers as Object, body as String, timeout as Integer, plex as Boolean, certificates as String) as Object
    test = GetGlobalAA().previewTest
    test.requests = test.requests + 1
    code = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    token = "nx_device_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    auth = headers["Authorization"]
    if method <> "POST" or headers.DoesExist("X-Plex-Token") or certificates <> "common:/certs/ca-bundle.crt" then return { code: 400, json: invalid }
    if Instr(1, url, "/requests") > 0 then
        if auth <> invalid or ParseJson(body)["providerServerId"] <> "fixture-plex" then return { code: 400, json: invalid }
        return { code: 201, json: { "deviceCode": code, "userCode": "ABCD-EFGH", "interval": 1, "expiresIn": 30 } }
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
