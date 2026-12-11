// Imported first by every test file. The hooks read the key and the address once, when they load, so a key in the
// shell would make in-process guard calls post test catches to a live workspace. Clear both before anything loads.
process.env.LINTSURE_API_KEY = "";
process.env.LINTSURE_URL = "http://127.0.0.1:9";
