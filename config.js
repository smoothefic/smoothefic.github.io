// Smoothefic front-end config. This is the one place to change the backend URL.
//
// Local test:  API_BASE_URL: "http://localhost:8080"
// GitHub Pages: API_BASE_URL: "https://YOUR-RENDER-SERVICE.onrender.com"
window.GIFHOST_CONFIG = {
  API_BASE_URL: "https://smoothefic-github-io.onrender.com",
  // Optional. Leave empty to build page links from the current site address.
  // Example: "https://smoothefic.github.io/"
  SITE_BASE_URL: "",
  // Must match the server's MAX_UPLOAD_MB. GitHub rejects files over 100 MB.
  MAX_UPLOAD_MB: 100,
  // Must match the server's MAX_VIDEO_SECONDS. Videos longer than this are not converted.
  MAX_VIDEO_SECONDS: 30,
};
