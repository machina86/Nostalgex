' Copyright (c) 2026 nostalgex-roku contributors, MIT License.
' Known-answer checks only. No network, account access, or saved state.
sub Main()
    aesOk = NxProofProbeAes()
    macOk = NxProofProbeMac()
    print "HTTP PROOF AES-128-CBC "; aesOk
    print "HTTP PROOF HMAC-SHA-256 "; macOk
    print "HTTP PROOF JWE INTEROP "; NxProofProbeEnvelope()
    print "HTTP PROOF CRYPTO PROBE DONE"
end sub

function NxProofProbeEnvelope() as Boolean
    key = "0101010101010101010101010101010101010101010101010101010101010101"
    sample = "eyJhbGciOiJkaXIiLCJlbmMiOiJBMTI4Q0JDLUhTMjU2In0..AgICAgICAgICAgICAgICAg.773vQ7KgSUlKvdyQr4dok-7ne1in8bw5POwi9btJJGI.h4tbChE3Xd4esAHTPoKGxw"
    payload = NxRokuHttpOpen(key, sample)
    if type(payload) <> "roAssociativeArray" or payload.fixture <> "proof" then return false
    if NxRokuHttpSeal(key, { fixture: "proof" }, "02020202020202020202020202020202") <> sample then return false
    damaged = Left(sample, Len(sample) - 3) + "AAA"
    return NxRokuHttpOpen(key, damaged) = invalid
end function

function NxProofProbeAes() as Boolean
    ' NIST SP 800-38A, F.2.1, first AES-128-CBC block.
    keyHex = "2b7e151628aed2a6abf7158809cf4f3c"
    ivHex = "000102030405060708090a0b0c0d0e0f"
    plainHex = "6bc1bee22e409f96e93d7e117393172a"
    encryptedHex = "7649abac8119b246cee98e9b12e9197d"
    cipher = CreateObject("roEVPCipher")
    if cipher = invalid then return false
    plain = CreateObject("roByteArray")
    plain.FromHexString(plainHex)
    if cipher.Setup(true, "aes-128-cbc", keyHex, ivHex, 0) <> 0 then return false
    encrypted = cipher.Process(plain)
    if type(encrypted) <> "roByteArray" or LCase(encrypted.ToHexString()) <> encryptedHex then return false
    if cipher.Setup(false, "aes-128-cbc", keyHex, ivHex, 0) <> 0 then return false
    decrypted = cipher.Process(encrypted)
    return type(decrypted) = "roByteArray" and LCase(decrypted.ToHexString()) = plainHex
end function

function NxProofProbeMac() as Boolean
    ' RFC 4231, test case 1.
    mac = CreateObject("roHMAC")
    if mac = invalid then return false
    key = CreateObject("roByteArray")
    key.FromHexString("0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b")
    input = CreateObject("roByteArray")
    input.FromAsciiString("Hi There")
    if mac.Setup("sha256", key) <> 0 then return false
    result = mac.Process(input)
    return type(result) = "roByteArray" and LCase(result.ToHexString()) = "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
end function
