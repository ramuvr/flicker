# Semgrep security scan, used by .github/workflows/semgrep.yml. Not part of the app.
# To run the same scan on your own computer, see README.md, "Security testing".
# Dependabot proposes a new version (tag and digest together) once a month.
FROM semgrep/semgrep:1.190.0@sha256:7addb2e70ff1a67e571b3b5ace219c6148b3cb0ba533008a6e1cf5d6ef164402
# Only the rules are downloaded: no usage data is sent and no version check is made.
ENV SEMGREP_SEND_METRICS=off SEMGREP_ENABLE_VERSION_CHECK=0
USER semgrep
# --error: fail if anything is found. --strict: fail if a file cannot be read, instead of
# passing without having checked it. --verbose: name that file.
CMD ["semgrep", "scan", "--error", "--strict", "--verbose", "--config", "p/default", "--config", "p/owasp-top-ten", "--config", "p/security-audit", "--config", "p/secrets"]
