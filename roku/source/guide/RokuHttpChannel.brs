' Copyright (c) 2026 nostalgex-roku contributors, MIT License.
' JWE compact serialization with dir and A128CBC-HS256 (RFC 7518).
' A separate transport key protects all Plex proof and device bearer traffic.
function NxRokuHttpHeader() as String
    return "eyJhbGciOiJkaXIiLCJlbmMiOiJBMTI4Q0JDLUhTMjU2In0"
end function

function NxRokuHttpHex(value as String, size as Integer) as Boolean
    return Len(value) = size and CreateObject("roRegex", "^[0-9a-f]+$", "").IsMatch(value)
end function

function NxRokuHttpHash(text as String) as String
    digest = CreateObject("roEVPDigest")
    if digest = invalid then return ""
    if digest.Setup("sha256") <> 0 then return ""
    bytes = CreateObject("roByteArray")
    bytes.FromAsciiString(text)
    return LCase(NxToStr(digest.Process(bytes)))
end function

function NxRokuHttpBase64(bytes as Object) as String
    return bytes.ToBase64String().Replace("+", "-").Replace("/", "_").Replace("=", "")
end function

function NxRokuHttpUnbase64(text as String) as Dynamic
    if not CreateObject("roRegex", "^[A-Za-z0-9_-]+$", "").IsMatch(text) then return invalid
    rest = Len(text) mod 4
    if rest = 1 then return invalid
    text = text.Replace("-", "+").Replace("_", "/")
    if rest = 2 then text = text + "=="
    if rest = 3 then text = text + "="
    bytes = CreateObject("roByteArray")
    bytes.FromBase64String(text)
    return bytes
end function

function NxRokuHttpTag(key as String, iv as Object, ciphertext as Object) as Dynamic
    mac = CreateObject("roHMAC")
    if mac = invalid then return invalid
    signingKey = CreateObject("roByteArray")
    signingKey.FromHexString(Left(key, 32))
    if mac.Setup("sha256", signingKey) <> 0 then return invalid
    header = CreateObject("roByteArray")
    header.FromAsciiString(NxRokuHttpHeader())
    headerBits = CreateObject("roByteArray")
    ' JWE AL encodes the 47-byte protected header's length in bits.
    headerBits.FromHexString("0000000000000178")
    mac.Update(header)
    mac.Update(iv)
    mac.Update(ciphertext)
    mac.Update(headerBits)
    digest = mac.Final()
    if type(digest) <> "roByteArray" or digest.Count() <> 32 then return invalid
    tag = CreateObject("roByteArray")
    tag.FromHexString(Left(digest.ToHexString(), 32))
    return tag
end function

function NxRokuHttpSeal(key as String, message as Object, ivHex as String) as String
    if not NxRokuHttpHex(key, 64) or not NxRokuHttpHex(ivHex, 32) then return ""
    cipher = CreateObject("roEVPCipher")
    if cipher = invalid then return ""
    if cipher.Setup(true, "aes-128-cbc", Right(key, 32), ivHex, 1) <> 0 then return ""
    plain = CreateObject("roByteArray")
    plain.FromAsciiString(FormatJson(message))
    ciphertext = cipher.Process(plain)
    if type(ciphertext) <> "roByteArray" or ciphertext.Count() = 0 then return ""
    iv = CreateObject("roByteArray")
    iv.FromHexString(ivHex)
    tag = NxRokuHttpTag(key, iv, ciphertext)
    if tag = invalid then return ""
    return NxRokuHttpHeader() + ".." + NxRokuHttpBase64(iv) + "." + NxRokuHttpBase64(ciphertext) + "." + NxRokuHttpBase64(tag)
end function

function NxRokuHttpOpen(key as String, sealed as String) as Dynamic
    prefix = NxRokuHttpHeader() + ".."
    if Len(sealed) > 262144 or Left(sealed, Len(prefix)) <> prefix then return invalid
    parts = Mid(sealed, Len(prefix) + 1).Split(".")
    if parts.Count() <> 3 then return invalid
    iv = NxRokuHttpUnbase64(parts[0])
    ciphertext = NxRokuHttpUnbase64(parts[1])
    tag = NxRokuHttpUnbase64(parts[2])
    if iv = invalid or ciphertext = invalid or tag = invalid then return invalid
    if iv.Count() <> 16 or tag.Count() <> 16 or ciphertext.Count() = 0 then return invalid
    expected = NxRokuHttpTag(key, iv, ciphertext)
    if expected = invalid then return invalid
    difference = 0
    for i = 0 to 15
        difference = difference + Abs(tag[i] - expected[i])
    end for
    if difference <> 0 then return invalid
    cipher = CreateObject("roEVPCipher")
    if cipher = invalid then return invalid
    if cipher.Setup(false, "aes-128-cbc", Right(key, 32), iv.ToHexString(), 1) <> 0 then return invalid
    plain = cipher.Process(ciphertext)
    if type(plain) <> "roByteArray" then return invalid
    return ParseJson(plain.ToAsciiString())
end function

function NxRokuHttpRequest(origin as String, serverId as String, channel as Object, path as String, credential as String, body as String, timeoutMs as Integer) as Object
    failed = { code: 503, json: invalid }
    headers = { "Content-Type": "application/json" }
    starting = path = "/api/v1/pairing/requests"
    nonce = NxToStr(channel.next)
    if not NxRokuHttpHex(nonce, 32) or channel.clock = invalid or channel.clock.TotalMilliseconds() >= 24000 then
        challenge = NxServerRequest("POST", origin + "/api/v1/roku/http-challenge", headers, "{}", 5000)
        if challenge.code = 429 or challenge.code < 0 then return { code: challenge.code, json: invalid }
        if challenge.code <> 200 or type(challenge.json) <> "roAssociativeArray" then return failed
        nonce = NxToStr(challenge.json.nonce)
        if not NxRokuHttpHex(nonce, 32) then return failed
    end if
    channel.next = ""
    ' The default Roku associative array lowercases keys when serialized.
    payload = CreateObject("roAssociativeArray")
    payload.SetModeCaseSensitive()
    payload["direction"] = "request"
    payload["origin"] = origin
    payload["serverId"] = serverId
    payload["nonce"] = nonce
    payload["path"] = path
    payload["authorization"] = credential
    payload["body"] = ParseJson(body)
    iv = LCase(CreateObject("roDeviceInfo").GetRandomUUID().Replace("-", ""))
    sealed = NxRokuHttpSeal(channel.key, payload, iv)
    if sealed = "" then return failed
    packet = FormatJson({ handle: channel.handle, nonce: nonce, sealed: sealed })
    result = NxServerRequest("POST", origin + "/api/v1/roku/http-exchange", headers, packet, timeoutMs)
    if result.code = 429 or result.code < 0 or (starting and result.code = 401) then return { code: result.code, json: invalid }
    if result.code <> 200 or type(result.json) <> "roAssociativeArray" then return failed
    response = NxRokuHttpOpen(channel.key, NxToStr(result.json.sealed))
    if type(response) <> "roAssociativeArray" then return failed
    if response.direction <> "response" or response.nonce <> nonce or not NxIsNumber(response.code) then return failed
    channel.next = NxToStr(response.next)
    channel.clock = CreateObject("roTimespan")
    return { code: response.code, json: response.value }
end function
