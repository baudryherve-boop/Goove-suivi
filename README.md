# Govee Suivi

Appli Android (Capacitor) de suivi en direct de thermomètres-hygromètres **Govee H5075** en Bluetooth.

L'appli écoute les annonces Bluetooth que chaque capteur diffuse toutes les 2 secondes environ. Elle ne se connecte pas aux capteurs, ce qui permet d'en suivre plusieurs en même temps sans compte Govee ni connexion internet.

## Fonctions

- Cartes en direct : température, humidité, point de rosée, tendance sur 10 min, batterie, signal
- Graphique (température, humidité ou point de rosée) sur 15 min, 1 h, 6 h, 24 h ou 7 j
- Statistiques min, moyenne et max par capteur, et écart entre capteurs
- Noms personnalisés et correction d'étalonnage par capteur
- Historique local de 30 jours, export CSV par le menu de partage Android
- Écran maintenu allumé (réglable)

## Installer l'APK

À chaque push sur `main`, GitHub Actions compile l'APK et le publie dans la release **latest** :

`https://github.com/<compte>/<dépôt>/releases/latest`

Télécharge `govee-suivi.apk` sur le téléphone et installe-le en autorisant les sources inconnues. Au premier lancement, accepte les autorisations Bluetooth et de localisation.

## Utilisation

1. Les capteurs à portée apparaissent sous « Détectés à proximité ».
2. Appuie sur « Suivre » pour chacun, ou sur « Tout suivre ».
3. Renomme chaque capteur avec le bouton ⋯ de sa carte.

## Limites

- L'écoute se met en pause quand l'appli passe en arrière-plan. Pour un enregistrement continu, laisse l'appli ouverte avec l'écran allumé.
- C'est un APK de débogage, non signé pour le Play Store.

## Structure

- `www/index.html` : toute l'appli, en un seul fichier (elle marche aussi en mode démo dans un navigateur)
- `capacitor.config.json` : configuration Capacitor
- `.github/workflows/build-apk.yml` : compilation automatique de l'APK
