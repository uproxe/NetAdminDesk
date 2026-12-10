// NetAdmin Desk для Android — простой SSH-клиент со списком сохранённых подключений.
// Зеркало Maven Central от Google стоит перед самим Maven Central: из CI Maven Central часто отвечает
// «429 Too Many Requests». Если на зеркале чего-то нет, Gradle берёт из следующего хранилища.
// (Адрес повторён дважды: блок pluginManagement не видит переменных файла.)
pluginManagement {
    repositories {
        google()
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        maven("https://maven-central.storage-download.googleapis.com/maven2/")
        mavenCentral()
    }
}
rootProject.name = "NetAdminDeskAndroid"
include(":app")
