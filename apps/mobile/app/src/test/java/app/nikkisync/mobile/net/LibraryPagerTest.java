package app.nikkisync.mobile.net;
import app.nikkisync.mobile.model.Models.*;
import java.util.*;
import java.util.concurrent.CancellationException;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.Test;
import static org.junit.Assert.*;

public class LibraryPagerTest {
    @Test public void realtimeBurstDuringFeedOrPagingQueuesAtMostOneUncoveredCheck(){
        var requests=new LibraryRefresh();
        assertTrue(requests.beginFeed());
        for(int i=11;i<=1000;i++)requests.observe(i);
        assertFalse(requests.beginFeed());
        requests.finishFeed();
        assertTrue(requests.needsCheck(999));
        assertTrue(requests.beginFeed());
        requests.observe(998);
        requests.finishFeed();
        assertFalse(requests.needsCheck(1000));
        requests.observe(2000);
        requests.beginSnapshot();
        requests.observe(2002);
        requests.observe(2001);
        assertTrue(requests.needsCheck(2001));
        assertFalse(requests.needsCheck(2002));
        assertTrue(requests.beginFeed());
        requests.finishFeed();
        assertFalse(requests.needsCheck(5)); // A rollback cannot loop on an old hint.
    }
    @Test public void reconnectAdvancesOnlyWithCompleteEmptyFeedAndMatchingHead()throws Exception{
        var saved=new LibraryPager.Snapshot(List.of(photo(1,1),photo(2,2)),12);
        for(Changes feed:List.of(new Changes(List.of(),20,false),new Changes(List.of(),19,false),
                new Changes(List.of(),20,true),new Changes(List.of(new Change(15,"asset.deleted","asset_2","2026")),20,false))){
            List<Integer> limits=new ArrayList<>();
            var result=LibraryPager.read((cursor,limit)->{limits.add(limit);return new AssetPage(List.of(photo(1,1)),limit==1?"more":null,20);},
                ()->true,null,saved,after->{assertEquals(12,after);return feed;});
            boolean reusable=!feed.fullResyncRequired()&&feed.items().isEmpty()&&feed.libraryRevision()==20;
            assertEquals(reusable,result.fromSnapshot());
            assertEquals(20,result.baselineRevision());
            assertEquals(reusable?List.of(1):List.of(1,500),limits);
            assertEquals(reusable?2:1,result.items().size());
        }
        var changed=LibraryPager.read((c,n)->new AssetPage(List.of(photo(3,1)),null,20),()->true,null,saved,
            after->new Changes(List.of(),20,false));
        assertFalse(changed.fromSnapshot());
        var cancelled=new java.util.concurrent.atomic.AtomicBoolean(false);
        assertThrows(CancellationException.class,()->LibraryPager.read((c,n)->new AssetPage(List.of(photo(1,1)),"more",20),
            ()->!cancelled.get(),null,saved,after->{cancelled.set(true);return new Changes(List.of(),20,false);}));
    }
    @Test public void permissionFenceDuringPagingDiscardsOldPagesBeforePublishingAndBoundsRetries()throws Exception{
        AtomicInteger calls=new AtomicInteger();
        var result=LibraryPager.read((cursor,limit)->switch(calls.incrementAndGet()){
            case 1 -> new AssetPage(List.of(photo(1,1)),"continue",10);
            case 2 -> new AssetPage(List.of(photo(2,2)),null,12);
            default -> new AssetPage(List.of(photo(2,2)),null,12);
        },()->true,null,null,after->new Changes(List.of(),12,true));
        assertEquals(3,calls.get());assertEquals(12,result.baselineRevision());
        assertEquals(List.of("asset_2"),result.items().stream().map(AssetSummary::assetId).toList());
        calls.set(0);
        assertThrows(IllegalStateException.class,()->LibraryPager.read((cursor,limit)->new AssetPage(List.of(photo(calls.incrementAndGet(),1)),
            cursor==null?"again":null,calls.get()),()->true,null,null,after->new Changes(List.of(),calls.get(),true)));
        assertEquals(4,calls.get());
    }
    @Test public void sourceDescriptorUpgradeInvalidatesAnOldSnapshotEvenWithoutMediaChanges()throws Exception{
        AssetSummary old=photo(1,1),fresh=old.withSource("D:\\Photos\\a.jpeg","D:\\Photos",456L);
        var result=LibraryPager.read((cursor,limit)->new AssetPage(List.of(fresh),null,12),()->true,null,new LibraryPager.Snapshot(List.of(old),12));
        assertFalse(result.fromSnapshot());assertEquals(fresh.sourcePath(),result.items().get(0).sourcePath());
    }
    @Test public void cachedHeadMismatchFallsBackAndCancellationCannotPublishAReusedSnapshot()throws Exception{
        var saved=new LibraryPager.Snapshot(List.of(photo(1,1)),12);AtomicInteger calls=new AtomicInteger();
        var result=LibraryPager.read((cursor,limit)->{calls.incrementAndGet();return new AssetPage(List.of(photo(2,1)),null,12);},()->true,null,saved);
        assertFalse(result.fromSnapshot());assertEquals("asset_2",result.items().get(0).assetId());assertEquals(2,calls.get());
        var current=new java.util.concurrent.atomic.AtomicBoolean(true);assertThrows(CancellationException.class,()->LibraryPager.read((cursor,limit)->{current.set(false);return new AssetPage(saved.items(),null,12);},current::get,null,saved));
    }
    @Test public void unchangedVerifiedSnapshotNeedsOnlyARevisionProbeAndChangedLibraryStillReadsAllPages()throws Exception{
        List<AssetSummary> saved=List.of(photo(1,1),photo(2,1));List<Integer> limits=new ArrayList<>();
        var result=LibraryPager.read((cursor,limit)->{limits.add(limit);return new AssetPage(List.of(saved.get(0)),"next",10);},()->true,null,new LibraryPager.Snapshot(saved,10));
        assertTrue(result.fromSnapshot());assertEquals(saved,result.items());assertEquals(List.of(1),limits);
        limits.clear();var changed=LibraryPager.read((cursor,limit)->{limits.add(limit);return limit==1?new AssetPage(List.of(photo(3,1)),"next",11):new AssetPage(List.of(photo(3,1),photo(1,1),photo(2,1)),null,11);},()->true,null,new LibraryPager.Snapshot(saved,10));
        assertFalse(changed.fromSnapshot());assertEquals(3,changed.items().size());assertEquals(List.of(1,500),limits);
    }
    static AssetSummary photo(int n,long revision){return new AssetSummary("asset_"+n,"photo","ready",null,null,revision,100,100,false,false,null,"preview",null,null);}
    @Test public void readsSixtyFiveThousandWithoutAPhotoCountLimitAndKeepsTheBaselineForChanges()throws Exception{
        AtomicInteger pages=new AtomicInteger();List<Integer> progress=new ArrayList<>();
        var result=LibraryPager.read((cursor,limit)->{
            assertEquals(500,limit);int start=cursor==null?0:Integer.parseInt(cursor);pages.incrementAndGet();List<AssetSummary> items=new ArrayList<>();
            for(int i=start;i<Math.min(start+limit,65000);i++)items.add(photo(i,1));
            return new AssetPage(items,start+limit<65000?String.valueOf(start+limit):null,pages.get()==1?10:20);
        },()->true,progress::add);
        assertEquals(65000,result.items().size());assertEquals(130,pages.get());assertEquals("asset_0",result.items().get(0).assetId());assertEquals("asset_64999",result.items().get(64999).assetId());
        assertEquals(10,result.baselineRevision());assertEquals(20,result.latestRevision());assertEquals(Integer.valueOf(65000),progress.get(progress.size()-1));
    }
    @Test public void repeatedCursorsAndEmptyContinuationFailWithoutInfiniteRequests()throws Exception{
        AtomicInteger calls=new AtomicInteger();
        assertThrows(IllegalStateException.class,()->LibraryPager.read((cursor,limit)->new AssetPage(List.of(photo(calls.incrementAndGet(),1)),"same",1),()->true,null));assertEquals(2,calls.get());
        assertThrows(IllegalStateException.class,()->LibraryPager.read((cursor,limit)->new AssetPage(List.of(),"next",1),()->true,null));
    }
    @Test public void overlappingPagesKeepNewerMetadataAndCancelledSessionsStopBeforeAnotherPage()throws Exception{
        var result=LibraryPager.read((cursor,limit)->cursor==null?new AssetPage(List.of(photo(1,1),photo(2,1)),"next",1):new AssetPage(List.of(photo(2,2),photo(3,1)),null,2),()->true,null);
        assertEquals(List.of("asset_1","asset_2","asset_3"),result.items().stream().map(AssetSummary::assetId).toList());assertEquals(2,result.items().get(1).revision());
        AtomicInteger calls=new AtomicInteger();assertThrows(CancellationException.class,()->LibraryPager.read((cursor,limit)->{calls.incrementAndGet();return new AssetPage(List.of(photo(1,1)),"next",1);},()->calls.get()==0,null));assertEquals(1,calls.get());
    }
}
