# Security

Please report vulnerabilities privately to contact@voicemaildetector.com, with the version
(`VERSION` exported by the package) and the steps to reproduce.

The client sends the API key only in the `Authorization` header, over TLS, to the API URL it is
given. Keep the key on your servers: never ship it to a browser or a mobile app.
