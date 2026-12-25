.class public Lfixture/Names;
.super Ljava/lang/Object;

.method public static find()Ljava/lang/String;
    .registers 1
    :try_start
    const-string v0, "fixture.override"
    invoke-static {v0}, Ljava/lang/System;->getProperty(Ljava/lang/String;)Ljava/lang/String;
    move-result-object v0
    if-eqz v0, :fallback
    return-object v0
    :fallback
    const-string v0, "helper_name"
    :try_end
    .catchall {:try_start .. :try_end} :failed
    return-object v0
    :failed
    move-exception v0
    throw v0
.end method
