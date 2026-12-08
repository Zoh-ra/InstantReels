# Rapport final — choix entre deux traductions suédoises (8 décembre 2026)

Branche `feature/langsweden`. `main` et `feature/projetInitial` non modifiées. Aucun texte de la traduction, PDF, jeu de données, instantané de base ni vidéo n'est versionné.

## 1. Fonctionnalité

Les projets suédois en mode « versets complets » proposent deux traducteurs, chacun identifié par une clé stable :
- **Knut Bernström**, *Koranens budskap* (`tanzil:sv.bernstrom`). C'est le choix par défaut, et c'est aussi celui des projets existants, qui n'ont pas de clé enregistrée.
- **Kent Asante Wennerström**, *Den ädla Koranen*, SSFU 2023 (`ssfu:sv.wennerstrom-2023`).

Le choix se fait à la création du projet et dans l'éditeur (onglet Contenu, section « Traduction »).

Règles :
- Changer de traducteur ne remplace que le texte des traductions. L'arabe, les scènes, le minutage, les médias, les styles, la marque et le QR code ne changent pas.
- Il n'y a jamais de repli d'un traducteur vers l'autre : s'il manque un verset, c'est une erreur.
- Le serveur vérifie le texte à chaque sauvegarde, export et changement de traducteur.
- Le rendu se fait toujours à partir de l'instantané du document pris au moment de l'export.
- Le mot à mot reste uniquement en français.

Voir D-24 dans [DECISIONS](../DECISIONS.md).

## 2. Base de données

- **Migration `20261208000100`** :
  - nouvelles colonnes de métadonnées dans `content_sources` ;
  - liste des comptes autorisés (`content_source_testers`) ;
  - politique RLS de `verse_translations` qui passe par `can_read_content_source()` ;
  - vue `verse_translation_options`.
- **Import Wennerström** : 6 236 versets, en accès `restricted`. Deux comptes sont autorisés : le compte de test et celui du propriétaire.
- **Correction auditée** : un seul verset, 20:87 (§4).
- **Données existantes inchangées.** Les empreintes avant et après sont identiques pour :
  - les traductions Hamidullah, Hilali et Bernström ;
  - le mot à mot et l'arabe ;
  - les pays par défaut ;
  - les 12 projets.
- **Restriction vérifiée en live** :
  - les comptes autorisés lisent 6 236 versets ;
  - un autre compte connecté en lit 0 ;
  - un visiteur anonyme est refusé ;
  - aucun compte ne peut s'ajouter lui-même à la liste ;
  - l'export est refusé côté serveur pour un compte non autorisé.

## 3. Éditeur sur mobile et tablette (D-25)

Le problème : l'aperçu restait fixé en haut de la colonne qui défile, donc les sections et les contrôles passaient dessous.

La correction :
- l'aperçu et les contrôles de lecture forment une zone fixe ;
- les panneaux défilent dans leur propre conteneur, en dessous ;
- un bouton permet de réduire l'aperçu ;
- les champs de fichier cachés ne reçoivent plus le focus clavier.

Le script `scripts/qa/mobile-panels-check.ts` vérifie qu'aucun contrôle n'est masqué : il active chaque contrôle de chaque panneau, sur 360 et 390 px (téléphones), 768 et 834 px (tablettes) et en version bureau. Tout passe. Les contrôles responsives existants passent aussi.

## 4. Fidélité du texte par rapport au PDF

Vérification indépendante de l'extraction (`scripts/translations/verify_sv_wennerstrom_pdf.py`), faite sur le texte tel qu'il est stocké dans Supabase. Le détail est dans [sv-wennerstrom.md](sv-wennerstrom.md).

| Contrôle | Résultat |
|---|---|
| Versets retrouvés mot pour mot dans le PDF, dans l'ordre | 6 234 / 6 236 |
| Frontières de versets | 0 anomalie |
| Notes de bas de page ou commentaires inclus dans un verset | 0 |
| Versets sur plusieurs pages | aucun dans cette édition |
| Caractères suédois et ponctuation | identiques au PDF (comparaison caractère par caractère) ; aucun caractère suspect |
| Fins de ligne | 9 traits d'union en fin de ligne analysés : 8 conformes, 1 erreur (20:87) |

**Erreur corrigée.** En 20:87, le texte stocké était « as- Sāmirī » alors que le PDF imprime « as-Sāmirī ». L'espace avait été ajoutée à tort lors de la reconstruction d'une fin de ligne. J'ai corrigé l'extracteur puis régénéré le jeu de données : seul ce verset change. La correction en base a été faite avec ton accord et enregistrée dans `content_revisions`.

**À confirmer par un relecteur humain :**
- 4:25 et 5:110 : le PDF contient lui-même un glyphe cassé (« til�låtelse »), restitué en « tillåtelse » ;
- les 12 décisions manuelles (retrait de commentaires imprimés en gras, coquille « tilllåter » conservée en 78:38) ;
- les décisions sur les traits d'union listées dans le rapport privé.

**Limite.** Ces contrôles automatiques prouvent que l'extraction est fidèle au PDF. Ils **ne sont pas une relecture humaine complète**.

## 5. Tests — exécution finale complète, en un seul passage

`scripts/qa/swedish-translations.ts`, lancé sur le build de production avec le vrai worker et le vrai Supabase : **72 vérifications réussies, 0 échec**, 4K comprise. Ce passage couvre :
- le sélecteur à la création du projet (au clavier) ;
- la création d'un projet avec chaque traducteur ;
- le changement de traducteur dans l'éditeur, dans les deux sens, sans perte de personnalisation (audio, vidéo de fond, styles, marque, fondu, minutage personnalisé) ;
- le rechargement de la page et la duplication ;
- la détection de texte trop grand (export bloqué, texte non raccourci) ;
- l'instantané utilisé pendant le rendu ;
- un export raté puis relancé ;
- les 3 projets suédois existants (lus, non modifiés), avec export d'une copie ;
- la non-régression en français et en anglais ;
- le refus d'accès pour un compte non autorisé ;
- l'affichage mobile.

| Export | Traducteur | Format | Durée | Audio | Taille | Rendu |
|---|---|---|---|---|---|---|
| Projet personnalisé 2:255–257 | Wennerström | 1080×1920, 30 i/s | 24,00 s | AAC | 2,0 Mo | 52 s |
| Projet personnalisé 2:255–257 | Wennerström | **2160×3840**, 30 i/s | 24,00 s | AAC | 3,9 Mo | 211 s |
| Projet personnalisé 2:255–257 | Bernström | 1080×1920 | 24,00 s | AAC | 2,0 Mo | 51 s |
| Projet personnalisé 2:255–257 | Bernström | **2160×3840** | 24,00 s | AAC | 3,9 Mo | 190 s |
| Sourate 112 | Wennerström | 1080×1920 | 20,27 s | — | 0,3 Mo | 31 s |
| Sourate 112 | Wennerström | **2160×3840** | 20,27 s | — | 0,7 Mo | 116 s |
| Copie d'un projet existant | Bernström (par défaut) | 1080×1920 | 33,60 s | — | 0,4 Mo | 49 s |

Autres vérifications :
- `scripts/qa/e2e-workflow.ts` (mot à mot FR en 1080p et 4K, versets complets FR, duplication, suppression) : tout passe.
- TypeScript sans erreur, lint propre, 42 tests unitaires, 30 contrôles de migration, test d'import, build de production.
- Données de test supprimées : 0 projet, 0 job, 0 média, 0 fichier de stockage sur le compte de test.

## 6. Limites restantes

- **Droits non confirmés :** Wennerström reste réservé aux comptes autorisés. Pour publier, il faudra une autorisation écrite, puis passer `availability = 'public'` et `license_status = 'verified'`, et ajouter l'attribution exigée.
- **Relecture humaine** du texte : non faite (§4).
- Les fichiers 4K de plus de 50 Mo restent sur le serveur de rendu (D-22).
