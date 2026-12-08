# Traduction suédoise de Kent Asante Wennerström : pipeline d'extraction

Statut : **évaluation technique privée**. Aucun import dans Supabase, aucune diffusion. Les droits ne sont pas confirmés.

## Fichiers

| Emplacement | Contenu | Git |
|---|---|---|
| `private/translations/sv-wennerstrom/source/sv-koranen-ar.pdf` | PDF fourni par la propriétaire du projet (SHA-256 `da8ab6cf…5da`) | ignoré (`/private/`, `*.pdf`) |
| `private/translations/sv-wennerstrom/dataset/` | `sv-wennerstrom.verses.json`, `.csv`, `source-metadata.json` | ignoré |
| `private/translations/sv-wennerstrom/reports/` | résumé d'extraction, vérification croisée, liste de revue, rendus de pages, rapport | ignoré |
| `private/translations/sv-wennerstrom/manual-review.json` | décisions de vérification manuelle (avec de courts extraits du texte) | ignoré |
| `scripts/translations/extract_sv_wennerstrom.py` | extraction (code seul, sans texte de la traduction) | versionnable |
| `scripts/translations/crosscheck_sv_wennerstrom.py` | vérification croisée indépendante | versionnable |
| `scripts/translations/render_pdf_pages.py` | rendu PNG de pages, pour la vérification visuelle | versionnable |

## Exécution

```powershell
python -m venv private/.venv
private/.venv/Scripts/python -m pip install pymupdf
private/.venv/Scripts/python -I scripts/translations/extract_sv_wennerstrom.py --pdf private/translations/sv-wennerstrom/source/sv-koranen-ar.pdf --out private/translations/sv-wennerstrom --manual-review private/translations/sv-wennerstrom/manual-review.json
private/.venv/Scripts/python -I scripts/translations/crosscheck_sv_wennerstrom.py private/translations/sv-wennerstrom/source/sv-koranen-ar.pdf private/translations/sv-wennerstrom/dataset/sv-wennerstrom.verses.json private/translations/sv-wennerstrom/reports/crosscheck-plaintext.json
```

Le pipeline est déterministe : relancé sur le même PDF, il produit les mêmes fichiers et ne crée aucun doublon.

## Méthode

- **Extraction directe** du calque texte avec PyMuPDF. Le PDF est un export InDesign au texte sélectionnable : aucun OCR, aucun modèle de langage.
- **Identification typographique** :
  - la traduction est en Cambria Bold 10 pt, colonne de gauche ;
  - le commentaire est en Cambria 9 pt, ses mots-clés en Bold Italic 9 pt ;
  - l'arabe est en KFGQPC HAFS et ArabicTypesetting ;
  - le titre de sourate est en Cambria Bold 11 pt ;
  - le numéro de page est en Cambria 8 pt.
- Un verset commence par `N. ` en début de ligne. Les variantes typographiques (`69 .`, ` 11.`, `54.”`) ne sont acceptées que si N est exactement le verset attendu, et chaque cas est consigné.
- Le texte avant le verset 1 (la basmala des sourates 2 à 114, sauf la 9) est mis à part et n'est jamais rattaché à un verset.
- **Seules des reconstructions mécaniques sont appliquées**, et chacune est journalisée dans `reconstruction` :
  - les lignes sont jointes et les traits d'union conditionnels (U+00AD) retirés ;
  - une coupure de fin de ligne par « - » n'est défaite que si la forme jointe est attestée ailleurs dans la traduction ;
  - les composés suspendus (« häst- eller ») sont conservés tels quels ;
  - NBSP devient une espace et les espaces multiples sont réduites ;
  - le texte est normalisé en Unicode NFC ;
  - le glyphe de salawat de la police arabe, extrait comme « J », est remplacé par U+FDFA (ﷺ).
- Les cas ambigus sont signalés. Les corrections décidées après vérification visuelle sont déclarées dans `manual-review.json` : uniquement des suppressions exactes de commentaire, ou la reconstruction de coupures. Si une entrée ne correspond plus exactement, le script échoue.
- **Contrôles** :
  - comparaison avec les 114 sourates et 6 236 versets de la numérotation Hafs (`packages/importer/src/hafs.ts`) ;
  - pour chaque page, le nombre de fins de versets arabes (ornement numéroté) est comparé à celui des fins de versets suédois ;
  - chaque verset doit se retrouver, mot pour mot, dans le flux texte brut de sa page, obtenu par une autre méthode d'extraction (`crosscheck`).

## Règles d'intégrité

Le pipeline ne génère, ne traduit, ne paraphrase et ne corrige rien. Les fautes présentes dans la source sont conservées et signalées : par exemple, « tilllåter » en 78:38. Le texte arabe d'InstantReels n'est pas touché. Cette traduction n'est jamais mélangée à celle de Bernström.

## Intégration dans l'application (2026-12-08)

- Source : `ssfu:sv.wennerstrom-2023` (définition : `scripts/translations/sources/ssfu-sv-wennerstrom-2023.json`).
- Migration `20261208000100_translation_sources.sql` appliquée ; import validé (6 236 versets, relecture octet par octet identique, réimport sans effet).
- Accès **restreint** (droits non confirmés) : seuls les comptes de `content_source_testers` lisent le texte (RLS). Pour autoriser un compte :
  `npm run import:verse-dataset -- <définition> <dataset> --commit --tester <email>` (ou `--tester-id <uuid>`), le dataset déjà importé n'est pas réinséré.
- Publication (uniquement après autorisation écrite des ayants droit) : `availability = 'public'`, `license_status = 'verified'`, et ajout de l'attribution exigée.
- Retrait d'un testeur : `delete from public.content_source_testers where source_id = … and user_id = …`.

## Vérification indépendante texte importé ↔ PDF (2026-12-08)

Script : `scripts/translations/verify_sv_wennerstrom_pdf.py` (n'utilise pas la logique de jointure des lignes de l'extracteur). Le texte vérifié est celui **stocké dans Supabase** (`scripts/db/export-source-text.ts`, export privé).

Méthode : flux de caractères de la typographie de traduction (Cambria Bold / Bold Italic 10 pt + police de symboles 10 pt) reconstruit directement depuis le PDF ; chaque verset est recherché, dans l'ordre canonique, en ignorant seulement les espaces et les traits d'union (comparaison en forme Unicode décomposée NFD, donc `Ŝ` = `S` + accent combinant). Contrôles : texte manquant ou tronqué, frontières de versets (le seul texte entre deux versets doit être le numéro du verset suivant), notes de bas de page et commentaires (aucun caractère d'une autre typographie dans un verset), versets sur plusieurs pages, caractères et ponctuation suédois, reconstruction des fins de ligne.

Résultats (après correction de 20:87) :
- 6 234 / 6 236 versets retrouvés mot pour mot, dans l'ordre ; 0 erreur de frontière ; 0 caractère hors typographie de traduction (aucune note ni commentaire dans un verset).
- 2 versets non retrouvés à l'identique : 4:25 et 5:110 — le PDF contient lui-même un glyphe cassé (`til�låtelse`) restitué en « tillåtelse » (décision manuelle documentée) : **à confirmer par un relecteur humain**.
- Texte de traduction hors versets : 108 basmalas suédoises de début de sourate (non numérotées, hors verset) et 12 segments expliqués (commentaires en gras retirés manuellement pour 7:83, 11:92, 12:101, 45:30 ; mots-clés de commentaire 5:5, 22:17 ; variantes de la basmala ; texte de 4:25 et 5:110).
- Aucun verset ne s'étend sur deux pages dans cette édition.
- Fins de ligne : 9 traits d'union en fin de ligne (hors traits d'union conditionnels) ; décisions listées dans le rapport privé `hyphen-decisions.csv`.
- **Erreur trouvée et corrigée** : 20:87 « as- Sāmirī » (espace ajoutée par la reconstruction d'une fin de ligne) → « as-Sāmirī » comme dans le PDF (p. 462). Cause corrigée dans l'extracteur (trait d'union avant majuscule = vrai trait d'union, joint sans espace) ; régénération : seul ce verset change ; correction en base journalisée dans `content_revisions` (`scripts/db/apply-dataset-corrections.ts`), version du jeu `extract:2`.
- Inventaire des caractères non ASCII conforme (å ä ö Å Ä Ö é, ” ’ ‘ ʻ –, translittérations ā ī ū ḥ ṣ ṭ Ṣ Ṭ Ḥ Ŝ ŝ ĝ T̂, ﷺ) ; pas de U+FFFD, de trait d'union conditionnel, de caractère de contrôle ni de double espace.

Ces contrôles automatiques prouvent la fidélité de l'extraction au PDF ; ils **ne remplacent pas une relecture humaine complète** (ils ne détectent pas, par exemple, une coquille présente dans le PDF lui-même, comme « tilllåter » en 78:38, conservée telle quelle).
