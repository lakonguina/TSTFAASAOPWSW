package com.dorabora.engine

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.mozilla.geckoview.WebRequestError

class ChromeErrorMapperTest {

    @Test
    fun certificateErrorsAreClassifiedSeparatelyFromNetworkFailures() {
        val badCert = WebRequestError(
            WebRequestError.ERROR_SECURITY_BAD_CERT,
            WebRequestError.ERROR_CATEGORY_SECURITY,
        )
        val dnsErr = WebRequestError(
            WebRequestError.ERROR_UNKNOWN_HOST,
            WebRequestError.ERROR_CATEGORY_URI,
        )
        assertTrue(ChromeErrorMapper.isCertificateError(badCert))
        assertFalse(ChromeErrorMapper.isCertificateError(dnsErr))
    }

    @Test
    fun geckoErrorCodesMapToAuthenticChromeNetIdentifiers() {
        assertEquals(
            "ERR_NAME_NOT_RESOLVED",
            ChromeErrorMapper.toChromeErrorCode(
                WebRequestError(WebRequestError.ERROR_UNKNOWN_HOST, WebRequestError.ERROR_CATEGORY_URI),
            ),
        )
        assertEquals(
            "ERR_CONNECTION_TIMED_OUT",
            ChromeErrorMapper.toChromeErrorCode(
                WebRequestError(WebRequestError.ERROR_NET_TIMEOUT, WebRequestError.ERROR_CATEGORY_NETWORK),
            ),
        )
        assertEquals(
            "ERR_INTERNET_DISCONNECTED",
            ChromeErrorMapper.toChromeErrorCode(
                WebRequestError(WebRequestError.ERROR_OFFLINE, WebRequestError.ERROR_CATEGORY_NETWORK),
            ),
        )
        assertEquals(
            "ERR_TOO_MANY_REDIRECTS",
            ChromeErrorMapper.toChromeErrorCode(
                WebRequestError(WebRequestError.ERROR_REDIRECT_LOOP, WebRequestError.ERROR_CATEGORY_NETWORK),
            ),
        )
    }

    @Test
    fun pdfBaseNameSanitizerStripsPathTraversalAndControlChars() {
        assertEquals("Quarterly_Report_2026", PdfPrintSupport.sanitizeBaseName("../../Quarterly/Report*2026\u0000"))
        assertEquals("webpage", PdfPrintSupport.sanitizeBaseName("   ...   "))
    }
}
