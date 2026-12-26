package io.github.nuttakulsv.thaitaxid;

public final class TaxIdException extends RuntimeException {
    public enum Code {
        /** Not 13 digits, or the check digit is wrong. Nothing was sent. */
        INVALID_ID,
        /** A service did not answer properly. This does not mean "not registered". */
        UNAVAILABLE
    }

    public final Code code;

    TaxIdException(Code code, String message) {
        super(message);
        this.code = code;
    }
}
