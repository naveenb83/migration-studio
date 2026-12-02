# Notices and credits

Third-party code and ideas used in this repository, and the terms they were used on.

## Job Constellation

UI and logic ported from https://github.com/TroyKirkland/JobConstellation by Troy Kirkland, used with the author's
permission.

Files: `app/server/lib/constellation.ts`, `app/server/lib/constellation-logic.ts`, `app/server/routes/constellation.ts`,
`app/client/public/constellation/` (the page and its vendored libraries), `app/client/src/pages/constellation/`.
The page's header comment lists each edit made to the original `index.html`.

The vendored browser libraries keep their own licence headers: Cytoscape.js, dagre and cytoscape-dagre (MIT).

## SSIS Viewer

`viewer.html` from https://github.com/TroyKirkland/SSISViewer by Troy Kirkland, used with the author's permission.

File: `app/client/public/ssis-viewer/viewer.html` (unchanged apart from a header comment). The app fills its
`embedded-packages` block in the browser, the same way the original `dtsx2html.py` does.

## Starter skills

The starter skills in `app/server/lib/starter_skills.ts` (Alteryx, Informatica PowerCenter and T-SQL to Databricks) were
written for this repository. They are generic and contain no customer content.
